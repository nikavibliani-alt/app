'use strict';
/**
 * Passport / ID photos. Only this server code ever touches them: no browser can read, list or write the files.
 *   passportUpload   a guest of a current booking adds one: checked, cleaned, encrypted, saved.
 *   passportView     the one way to see one: the owner's own Google sign-in. Every opening and refusal is logged.
 *   passportInfo     owner: how often each photo was opened and until when it is kept.
 *   passportDelete   owner: delete one that is past its date.
 *   passportCleanup  daily: finds photos past their date (deletes them only when DELETE_ENABLED).
 *   passportSentry   daily: tries to read passports as an outsider and raises the alarm if anything opens.
 * These run as their own service account, the only one allowed to read the photo key.
 */
const crypto = require('crypto');
const { passportPath } = require('../lib/passport-path');
const seals = require('../lib/photo-seal');
const owner = require('../lib/passport-owner');
const keep = require('../lib/passport-retention');
const M = require('../lib/guest-match');
const { tbilisiToday } = require('../lib/guest-unlock');
const api = require('./guestApi');

const BUCKET = 'sleepy-5c962.firebasestorage.app';
const VAULT_ACCOUNT = 'passport-vault@sleepy-5c962.iam.gserviceaccount.com';
const VIEW_URL = 'https://europe-west1-sleepy-5c962.cloudfunctions.net/passportView';
const ADMIN_ORIGINS = ['https://app.maxelaapartments.com', 'https://sleepy-5c962.web.app'];
const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPTED = ['image/jpeg', 'image/png', 'image/heic', 'application/pdf'];
const KIND = 'passport';
const LOG = 'passport_log';
const BURST_LIMIT = 5;
const BURST_MS = 10 * 60 * 1000;
const DELETE_ENABLED = true;   // switched on by the owner on 11 Dec 2026, after seeing the count

const no = (errorCode, message) => ({ ok: false, errorCode, message });
const isCancelled = r => String(r.status || '').toUpperCase() === 'CANCELLED';
const text = (v, max) => String(v || '').slice(0, max);
const photoId = path => String(path).split('/')[2] || '';
const deviceId = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : '');
const clock = ms => new Date(ms + 4 * 3600 * 1000).toISOString().slice(11, 16);

/** The file's real kind, from its first bytes (what the browser claims is not trusted). */
function sniff(buf) {
  if (buf.length < 16) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|heif|hevc|mif1|msf1)$/.test(buf.toString('ascii', 8, 12))) return 'image/heic';
  if (buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return '';
}

// ------------------------------------------------------------------ upload

/** Booking numbers the caller has shown they belong to. */
async function callerBases(ctx, params) {
  const token = typeof params.guestToken === 'string' ? params.guestToken.slice(0, 80) : '';
  if (token) {
    const own = await api.ownBases(ctx, token);
    if (own && !own.guest.companionGuest && own.bases.size) return [...own.bases];
  }
  const payload = typeof params.proof === 'string' && params.proof ? ctx.verifyProof(params.proof.slice(0, 2000)) : null;
  return payload && Array.isArray(payload.bases) ? payload.bases : [];
}

async function currentBooking(ctx, bases) {
  const today = ctx.today();
  for (const base of bases.slice(0, 10)) {
    const rows = await ctx.listReservationsByNumberPrefix(base);
    if (rows.some(r => M.reservationBaseNum(r.reservationNumber || r.id) === base && !isCancelled(r) && (r.checkout || r.checkOut || '') >= today)) return base;
  }
  return '';
}

async function runPassportUpload(ctx, params, meta = {}) {
  const data = typeof params.data === 'string' ? params.data : '';
  if (!data) return no('BAD_REQUEST', 'No file');
  if (data.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) return no('TOO_LARGE', 'The file is over 10 MB.');
  if (await api.limitedStrict(ctx, 'passport-ip:' + (meta.ip || '?'), 30, 600)) return no('RATE_LIMITED', 'Too many uploads. Please wait a few minutes.');
  const base = await currentBooking(ctx, await callerBases(ctx, params));
  if (!base) return no('FORBIDDEN', 'Find your booking first.');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_BYTES) return no('TOO_LARGE', 'The file is over 10 MB.');
  const type = sniff(buf);
  if (!ACCEPTED.includes(type)) return no('BAD_TYPE', 'Please upload a photo or a PDF.');
  const key = ctx.photoKey();
  if (!key) return no('UNAVAILABLE', "Photos can't be sent right now");   // never saved unencrypted
  if (await api.limitedStrict(ctx, 'passport-booking:' + base, 8, 86400)) return no('RATE_LIMITED', 'Too many uploads for this booking today.');
  let clean;
  try {
    clean = await ctx.clean(buf, type);
  } catch (e) {
    console.warn('[passportUpload] unreadable file', type, e && e.message);
    return no('BAD_TYPE', 'This file could not be read. Please take a new photo and send that.');
  }
  const path = `passport_uploads/${crypto.randomUUID()}/${crypto.randomUUID()}`;
  await ctx.saveFile(path, seals.seal(key, clean.data, base, KIND), {
    sealed: seals.SEALED, keyName: seals.keyName(key), bookingId: base, kind: KIND, origType: clean.type, uploadedAt: new Date(ctx.now()).toISOString(),
  });
  await ctx.addDocData(LOG, { action: 'upload', ms: ctx.now(), booking: base, photo: photoId(path), path, ip: meta.ip || '' });
  return { ok: true, path };
}

// ------------------------------------------------------------------ alerts

async function push(ctx, payload) {
  try {
    await ctx.push({ url: '/checkin-admin', ...payload });
  } catch (e) {
    console.error('[passport] push failed', e && e.message);
  }
}

/** An alarm, but not the same one over and over: every attempt is still logged. */
async function alarm(ctx, name, max, windowSec, title, body) {
  if (await api.limited(ctx, 'passport-alarm:' + name, max, windowSec)) return;
  await push(ctx, { title, body, tag: `passport-alarm-${name}-${ctx.now()}` });
}

async function refused(ctx, entry, reason) {
  await ctx.addDocData(LOG, { ...entry, action: 'refused', reason });
  if (!(await api.limited(ctx, 'passport-alarm:refused', 30, 3600))) {
    await push(ctx, { title: 'Passport access refused', body: `${reason}${entry.email ? ': ' + entry.email : ''}`, tag: `passport-refused-${ctx.now()}` });
  } else {
    await alarm(ctx, 'refused-flood', 1, 3600, 'Many passport attempts refused', 'More are being refused. Each one is in the log.');
  }
}

async function tellOwner(ctx, entry, knownDevice) {
  await push(ctx, { title: 'Passport opened', body: `Booking ${entry.booking || 'unknown'} at ${clock(entry.ms)}`, tag: `passport-open-${entry.ms}` });
  if (!knownDevice) {
    await push(ctx, { title: 'Passport opened from a new device', body: text(entry.agent, 90) || 'Unknown device', tag: `passport-device-${entry.ms}` });
  }
  const recent = (await ctx.logSince(entry.ms - BURST_MS)).filter(r => r.action === 'open').length;
  if (recent > BURST_LIMIT) await alarm(ctx, 'burst', 1, BURST_MS / 1000, 'Many passports opened', `${recent} openings within 10 minutes`);
}

// ------------------------------------------------------------------ view

// The daily safety check calls the view as a stranger would. This mark, which only the photo key can make, keeps its
// calls from raising the alarm; it grants nothing.
const probeMark = (key, ms) => crypto.createHmac('sha256', key).update('passport-probe|' + new Date(ms).toISOString().slice(0, 13)).digest('hex');
const isProbe = (key, mark, ms) => !!key && !!mark && [ms, ms - 3600 * 1000].some(t => probeMark(key, t) === mark);

async function whoIs(ctx, token) {
  if (!token) return null;
  try { return await ctx.verifyIdToken(token); } catch (e) {
    console.warn('[passport] sign-in not accepted:', (e && (e.code || e.message)) || 'unknown');   // never the token
    return null;
  }
}

function logEntry(ctx, who, req, path) {
  return {
    ms: ctx.now(), photo: path ? photoId(path) : '', path, booking: '', guestId: text(req.guestId, 80),
    email: text(who && who.email, 120).toLowerCase(), account: owner.accountMark(who),
    device: deviceId(req.device), agent: text(req.agent, 200), ip: text(req.ip, 60),
  };
}

/** { status, data?, type? }. The picture only ever leaves after the opening has been written down. */
async function runPassportView(ctx, req) {
  const who = await whoIs(ctx, req.token);
  const path = passportPath(req.path);
  const base = logEntry(ctx, who, req, path);
  if (!owner.isPassportOwner(who, ctx.ownerPin)) {
    if (isProbe(ctx.photoKey(), req.probe, base.ms)) return { status: 401 };
    await refused(ctx, base, !req.token ? 'no sign-in' : !who ? 'sign-in not valid' : 'not the owner account');
    return { status: who ? 403 : 401 };
  }
  const info = path ? await ctx.fileInfo(path) : null;
  if (!info) return { status: 404 };
  const meta = info.metadata || {};
  let data = await ctx.readFile(path);
  let type = info.contentType || '';
  if (meta.sealed === seals.SEALED) {
    const key = ctx.photoKey();
    if (!key) return { status: 503 };
    data = seals.open(key, data, meta.bookingId, meta.kind);
    type = meta.origType;
  }
  const picture = await ctx.watermark(data, type, `Maxela check-in only - ${ctx.today()}`);
  const entry = { ...base, action: 'open', booking: meta.bookingId || '' };
  const knownDevice = !!entry.device && (await ctx.logWhere('device', entry.device, 50)).some(r => r.action === 'open');
  await ctx.addDocData(LOG, entry);
  await tellOwner(ctx, entry, knownDevice);
  return { status: 200, data: picture.data, type: picture.type };
}

// ------------------------------------------------------------------ retention

async function bookingCheckouts(ctx, base, cache) {
  if (!base || base === 'unlinked') return [];
  if (!cache.has(base)) {
    const rows = await ctx.listReservationsByNumberPrefix(base);
    cache.set(base, rows.filter(r => M.reservationBaseNum(r.reservationNumber || r.id) === base).map(r => r.checkout || r.checkOut || ''));
  }
  return cache.get(base);
}

/** The last day this photo is kept, from every booking that points at it. */
async function untilFor(ctx, info, linked, cache = new Map()) {
  const meta = info.metadata || {};
  const bases = new Set([meta.bookingId, ...linked.map(g => M.reservationBaseNum(g.matchedReservationId || ''))].filter(Boolean));
  const checkouts = linked.map(g => g.checkoutDate || '');
  for (const base of bases) checkouts.push(...await bookingCheckouts(ctx, base, cache));
  return keep.keepUntil({ checkouts, uploaded: meta.cloudinaryUploaded || meta.uploadedAt || info.timeCreated });
}

// A hold (a dispute, a claim, a legal matter) keeps a photo whatever its date: a booking record marked passportHold
// holds every file of that booking, and a single file can be marked too.
const heldBookings = async ctx => new Set((await ctx.heldGuests()).map(g => M.reservationBaseNum(g.matchedReservationId || '')).filter(Boolean));
const onHold = (info, linked, bookings) => (info.metadata || {}).hold === 'true' || linked.some(g => g.passportHold === true) || bookings.has((info.metadata || {}).bookingId);

async function requireOwner(ctx, auth, meta) {
  const who = auth && auth.token;
  if (owner.isPassportOwner(who, ctx.ownerPin)) return who;
  await refused(ctx, logEntry(ctx, who, meta, ''), who ? 'not the owner account' : 'no sign-in');
  throw Object.assign(new Error('Only the owner can do this'), { code: 'permission-denied' });
}

async function runPassportInfo(ctx, params, auth, meta = {}) {
  await requireOwner(ctx, auth, meta);
  const paths = [...new Set((Array.isArray(params.paths) ? params.paths : []).map(passportPath).filter(Boolean))].slice(0, 100);
  const photos = {};
  const cache = new Map();
  const holds = await heldBookings(ctx);
  for (const path of paths) {
    const info = await ctx.fileInfo(path);
    const opens = (await ctx.logWhere('photo', photoId(path), 1000)).filter(r => r.action === 'open');
    const until = info ? await untilFor(ctx, info, await ctx.guestsByPassport(path), cache) : '';
    const held = !!info && onHold(info, await ctx.guestsByPassport(path), holds);
    photos[path] = { exists: !!info, opened: opens.length, lastMs: opens.reduce((a, r) => Math.max(a, r.ms || 0), 0), until, held, due: !held && keep.isDue(until, ctx.today()) };
  }
  return { ok: true, photos };
}

async function removePhoto(ctx, path, linked, by) {
  await ctx.deleteFile(path);
  for (const g of linked) await ctx.updateGuest(g.id, { passportUrl: '', passportDeletedAt: ctx.today() });
  await ctx.addDocData(LOG, { action: 'delete', ms: ctx.now(), photo: photoId(path), path, email: by });
}

async function runPassportDelete(ctx, params, auth, meta = {}) {
  const who = await requireOwner(ctx, auth, meta);
  const path = passportPath(params.path);
  const info = path ? await ctx.fileInfo(path) : null;
  if (!info) return no('NOT_FOUND', 'No such photo');
  const linked = await ctx.guestsByPassport(path);
  if (onHold(info, linked, await heldBookings(ctx))) return no('ON_HOLD', 'This photo is on hold and is not deleted');
  const until = await untilFor(ctx, info, linked);
  if (!keep.isDue(until, ctx.today())) return no('TOO_EARLY', until ? `This photo is kept until ${until}` : 'Its check-out date is not known');
  await removePhoto(ctx, path, linked, String(who.email).toLowerCase());
  return { ok: true };
}

async function runPassportCleanup(ctx, { enabled = DELETE_ENABLED } = {}) {
  const files = await ctx.listFiles('passport_uploads/');
  const byPath = new Map();
  for (const g of await ctx.passportGuests()) {
    const path = passportPath(g.passportUrl);
    if (path) byPath.set(path, [...(byPath.get(path) || []), g]);
  }
  const cache = new Map();
  const due = [];
  let unknown = 0;
  let held = 0;
  const holds = await heldBookings(ctx);
  for (const file of files) {
    const linked = byPath.get(file.name) || [];
    const until = await untilFor(ctx, file, linked, cache);
    if (onHold(file, linked, holds)) held++;
    else if (!until) unknown++;
    else if (keep.isDue(until, ctx.today())) due.push({ path: file.name, linked, until });
  }
  let deleted = 0;
  if (enabled) {
    for (const d of due) {
      try { await removePhoto(ctx, d.path, d.linked, 'daily cleanup'); deleted++; }
      catch (e) { console.error('[passportCleanup] could not delete', photoId(d.path), e && e.message); }
    }
  }
  const summary = {
    ms: ctx.now(), enabled, total: files.length, due: due.length, deleted, unknown, held,
    dueWithBooking: due.filter(d => d.linked.length).length,
    oldestUntil: due.map(d => d.until).sort()[0] || '',
    logLinesRemoved: await ctx.deleteLogBefore(ctx.now() - keep.LOG_KEEP_DAYS * 86400 * 1000),
  };
  await ctx.addDocData('passport_cleanup', summary);
  return summary;
}

// ------------------------------------------------------------------ outsider check

async function runPassportSentry(ctx) {
  const files = (await ctx.listFiles('passport_uploads/')).sort((a, b) => String(a.timeCreated).localeCompare(String(b.timeCreated)));
  const problems = [];
  let checked = 0;
  const outsider = async (what, url, init) => {
    const status = await ctx.anonStatus(url, init);
    checked++;
    if (status >= 200 && status < 300) problems.push(`${what} opened`);
  };
  for (const f of [...new Set([...files.slice(0, 3), ...files.slice(-3)])]) {
    await outsider('A file at its direct address', `https://storage.googleapis.com/${BUCKET}/${f.name}`);
    await outsider('A file through Firebase', `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(f.name)}?alt=media`);
  }
  await outsider('The file list', `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o?prefix=passport_uploads/`);
  await outsider('The Firebase file list', `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o?prefix=passport_uploads%2F`);
  for (const [old, url] of [['The old viewing link address', 'passportFile?t=x'], ['The old link maker', 'passportLink']]) {
    await outsider(old, VIEW_URL.replace('passportView', url));
  }
  const key = ctx.photoKey();
  const mark = key ? { 'x-passport-probe': probeMark(key, ctx.now()) } : {};
  const body = JSON.stringify({ path: files.length ? files[files.length - 1].name : '' });
  await outsider('The viewing address without sign-in', VIEW_URL, { method: 'POST', headers: { 'content-type': 'application/json', ...mark }, body });
  await outsider('The viewing address with a made-up sign-in', VIEW_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer made.up.token', ...mark }, body });
  const unsealed = files.filter(f => (f.metadata || {}).sealed !== seals.SEALED).length;
  if (unsealed) problems.push(`${unsealed} stored files are not encrypted`);
  const linked = files.filter(f => (f.metadata || {}).firebaseStorageDownloadTokens).length;
  if (linked) problems.push(`${linked} files have a download link`);
  if (!key) problems.push('The photo key is missing');
  // Encrypting the old files left unencrypted copies recoverable for 7 days. Say so once, when the last one is gone.
  const recoverable = (await ctx.listSoftDeleted('passport_uploads/')).filter(f => (f.metadata || {}).sealed !== seals.SEALED).length;
  const state = await ctx.readState();
  if (recoverable) {
    await ctx.writeState({ hadRecoverable: true });
  } else if (state.hadRecoverable && !state.toldGone && !unsealed) {
    await push(ctx, { title: 'No unencrypted passport copy is left', body: 'The 7-day recovery period is over and storage holds only encrypted files.', tag: 'passport-gone' });
    await ctx.writeState({ toldGone: true });
  }
  const result = { ms: ctx.now(), checked, files: files.length, recoverableUnencrypted: recoverable, problems };
  await ctx.addDocData('passport_sentry', result);
  if (problems.length) await push(ctx, { title: 'Passport safety check failed', body: problems.slice(0, 3).join('. '), tag: 'passport-sentry' });
  return result;
}

// ------------------------------------------------------------------ live wiring

function liveCtx({ proofSecret, keyText, send }) {
  const { getStorage } = require('firebase-admin/storage');
  const { getFirestore } = require('firebase-admin/firestore');
  const { getAuth } = require('firebase-admin/auth');
  const images = require('../lib/passport-image');
  const bucket = getStorage().bucket(BUCKET);
  const db = getFirestore();
  const rows = snap => snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const described = m => ({ metadata: m.metadata || {}, contentType: m.contentType, timeCreated: m.timeCreated, generation: m.generation });
  const write = (path, buf, metadata, generation) => bucket.file(path).save(buf, {
    resumable: false,
    preconditionOpts: { ifGenerationMatch: generation },
    metadata: { contentType: 'application/octet-stream', cacheControl: 'no-store', metadata },
  });
  return {
    ...api.buildLiveCtx({ proofSecret }),
    today: () => tbilisiToday(),
    now: () => Date.now(),
    photoKey: () => seals.keyFrom(keyText),
    clean: images.cleanUpload,
    watermark: images.watermark,
    saveFile: (path, buf, metadata) => write(path, buf, metadata, 0),
    replaceFile: write,
    readFile: async path => (await bucket.file(path).download())[0],
    fileInfo: async path => {
      const file = bucket.file(path);
      const [there] = await file.exists();
      return there ? described((await file.getMetadata())[0]) : null;
    },
    listFiles: async prefix => (await bucket.getFiles({ prefix }))[0].map(f => ({ name: f.name, ...described(f.metadata) })),
    deleteFile: path => bucket.file(path).delete({ ignoreNotFound: true }),
    guestsByPassport: async path => rows(await db.collection('checkin_guests').where('passportUrl', '==', path).get()),
    passportGuests: async () => rows(await db.collection('checkin_guests').where('passportUrl', '>', '').get()),
    heldGuests: async () => rows(await db.collection('checkin_guests').where('passportHold', '==', true).get()),
    listSoftDeleted: async prefix => (await bucket.getFiles({ prefix, softDeleted: true }))[0].map(f => ({ name: f.name, ...described(f.metadata) })),
    readState: async () => (await db.collection('passport_state').doc('sentry').get()).data() || {},
    writeState: patch => db.collection('passport_state').doc('sentry').set(patch, { merge: true }),
    updateGuest: (id, patch) => db.collection('checkin_guests').doc(id).set(patch, { merge: true }),
    logWhere: async (field, value, max) => (value ? rows(await db.collection(LOG).where(field, '==', value).limit(max).get()) : []),
    logSince: async ms => rows(await db.collection(LOG).where('ms', '>=', ms).get()),
    deleteLogBefore: async ms => {
      const old = await db.collection(LOG).where('ms', '<', ms).limit(400).get();
      if (old.empty) return 0;
      const batch = db.batch();
      old.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      return old.size;
    },
    uploadLog: async () => rows(await db.collection('passport_views').where('action', '==', 'upload').get()),
    verifyIdToken: token => getAuth().verifyIdToken(token, true),
    push: send,
    anonStatus: async (url, init) => {
      try { return (await fetch(url, { redirect: 'manual', ...init })).status; } catch (e) { return 0; }
    },
  };
}

/** What every function that touches passports is deployed with. */
function vaultOptions() {
  const { defineSecret } = require('firebase-functions/params');
  const secrets = ['GUEST_PROOF_SECRET', 'CHECKIN_PHOTO_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'].map(name => defineSecret(name));
  const [proofSecret, photoKey] = secrets;
  return {
    options: { region: 'europe-west1', serviceAccount: VAULT_ACCOUNT, secrets, maxInstances: 5 },
    ctx: () => liveCtx({ proofSecret: proofSecret.value(), keyText: photoKey.value(), send: require('../lib/security-push').sendSecurityPush }),
  };
}

const agentOf = req => (req && req.headers && req.headers['user-agent']) || '';

function registerCloudFunctions() {
  const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
  const { onSchedule } = require('firebase-functions/v2/scheduler');
  const vault = vaultOptions();

  const passportUpload = onCall({ ...vault.options, timeoutSeconds: 60, memory: '2GiB', concurrency: 2 }, async request => {
    try {
      return await runPassportUpload(vault.ctx(), request.data || {}, { ip: api.clientIp(request) });
    } catch (err) {
      console.error('[passportUpload]', err && err.message);
      throw new HttpsError('internal', 'Upload failed');
    }
  });

  const passportView = onRequest({ ...vault.options, invoker: 'public', cors: ADMIN_ORIGINS, timeoutSeconds: 60, memory: '2GiB', concurrency: 2 }, async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
    if (req.method !== 'POST') { res.status(405).send(''); return; }
    const auth = String(req.get('authorization') || '');
    const body = req.body || {};
    try {
      const out = await runPassportView(vault.ctx(), {
        token: auth.startsWith('Bearer ') ? auth.slice(7) : '', path: body.path, guestId: body.guestId, device: body.device,
        agent: agentOf(req), ip: api.clientIp({ rawRequest: req }), probe: req.get('x-passport-probe') || '',
      });
      if (out.status !== 200) { res.status(out.status).send(''); return; }
      res.set({ 'Content-Type': out.type, 'Content-Disposition': 'inline' }).status(200).send(out.data);
    } catch (err) {
      console.error('[passportView]', err && err.message);
      res.status(500).send('');
    }
  });

  const owned = (name, run) => onCall({ ...vault.options, timeoutSeconds: 60 }, async request => {
    try {
      return await run(vault.ctx(), request.data || {}, request.auth, { ip: api.clientIp(request), agent: agentOf(request.rawRequest), device: (request.data || {}).device });
    } catch (err) {
      if (err.code === 'permission-denied') throw new HttpsError('permission-denied', err.message);
      console.error(`[${name}]`, err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });

  const daily = (schedule, run) => onSchedule({ ...vault.options, schedule, timeZone: 'Asia/Tbilisi', timeoutSeconds: 540, memory: '512MiB' }, async () => {
    console.log(JSON.stringify(await run(vault.ctx())));
  });

  return {
    passportUpload,
    passportView,
    passportInfo: owned('passportInfo', runPassportInfo),
    passportDelete: owned('passportDelete', runPassportDelete),
    passportCleanup: daily('30 4 * * *', ctx => runPassportCleanup(ctx)),
    passportSentry: daily('0 5 * * *', ctx => runPassportSentry(ctx)),
  };
}

module.exports = {
  runPassportUpload, runPassportView, runPassportInfo, runPassportDelete, runPassportCleanup, runPassportSentry,
  sniff, probeMark, vaultOptions, registerCloudFunctions, MAX_BYTES, KIND, DELETE_ENABLED,
};
