'use strict';
/**
 * Passport / ID files. They live in private storage that no browser can read, list or write directly.
 *   passportUpload  a guest of a current booking adds one (the proof from the booking search, or their own link).
 *   passportLink    the signed-in admin gets a link to one file that works for two minutes.
 *   passportFile    serves the file for such a link.
 * Every upload, link and view is recorded in passport_views.
 */
const crypto = require('crypto');
const proofLib = require('../lib/guest-proof');
const { passportPath } = require('../lib/passport-path');
const { isAdmin } = require('../lib/adminAccess');
const M = require('../lib/guest-match');
const { tbilisiToday } = require('../lib/guest-unlock');
const api = require('./guestApi');

const BUCKET = 'sleepy-5c962.firebasestorage.app';
const MAX_BYTES = 10 * 1024 * 1024;
const LINK_MS = 2 * 60 * 1000;
const LOG = 'passport_views';

const no = (errorCode, message) => ({ ok: false, errorCode, message });
const isCancelled = r => String(r.status || '').toUpperCase() === 'CANCELLED';

/** The file's real kind, from its first bytes (what the browser claims is not trusted). */
function sniff(buf) {
  if (buf.length < 16) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|heif|hevc|mif1|msf1|avif)$/.test(buf.toString('ascii', 8, 12))) return 'image/heic';
  if (buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return '';
}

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
  const today = (ctx.testClock && ctx.testClock.today) || tbilisiToday();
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
  if (await api.limited(ctx, 'passport-ip:' + (meta.ip || '?'), 30, 600)) return no('RATE_LIMITED', 'Too many uploads. Please wait a few minutes.');
  const base = await currentBooking(ctx, await callerBases(ctx, params));
  if (!base) return no('FORBIDDEN', 'Find your booking first.');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_BYTES) return no('TOO_LARGE', 'The file is over 10 MB.');
  const type = sniff(buf);
  if (!type) return no('BAD_TYPE', 'Please upload a photo or a PDF.');
  if (await api.limited(ctx, 'passport-booking:' + base, 8, 86400)) return no('RATE_LIMITED', 'Too many uploads for this booking today.');
  const path = `passport_uploads/${crypto.randomUUID()}/${crypto.randomUUID()}`;
  await ctx.saveFile(path, buf, type);
  await ctx.addDocData(LOG, { action: 'upload', path, booking: base, ip: meta.ip || '', at: ctx.serverTimestamp() });
  return { ok: true, path };
}

// A key of its own, so that a booking proof can never be used as a file link or the other way round.
const linkKey = secret => crypto.createHmac('sha256', String(secret)).update('passport-link-v1').digest('hex');
const makeLink = (secret, path, nowMs = Date.now()) => proofLib.sign(linkKey(secret), { p: path }, nowMs, LINK_MS);
function readLink(secret, token, nowMs = Date.now()) {
  const payload = proofLib.verify(linkKey(secret), token, nowMs);
  return payload ? passportPath(payload.p) : '';
}

async function runPassportLink(ctx, params, auth, meta = {}) {
  if (!isAdmin(auth)) throw Object.assign(new Error('Sign in with the admin Google account'), { code: 'permission-denied' });
  const path = passportPath(params.path);
  const info = path ? await ctx.fileInfo(path) : null;
  if (!info) return no('NOT_FOUND', 'No such file');
  await ctx.addDocData(LOG, {
    action: 'link', path, by: String(auth.token.email).toLowerCase(), guestId: String(params.guestId || '').slice(0, 80),
    ip: meta.ip || '', agent: String(meta.agent || '').slice(0, 200), at: ctx.serverTimestamp(),
  });
  return { ok: true, url: `${ctx.linkBase}?t=${encodeURIComponent(makeLink(ctx.linkSecret, path))}`, contentType: info.contentType || '', expiresInSeconds: LINK_MS / 1000 };
}

function liveCtx(secret) {
  const { getStorage } = require('firebase-admin/storage');
  const bucket = getStorage().bucket(BUCKET);
  return {
    ...api.buildLiveCtx({ proofSecret: secret }),
    saveFile: (path, buf, contentType) => bucket.file(path).save(buf, { resumable: false, contentType, preconditionOpts: { ifGenerationMatch: 0 } }),
    fileInfo: async path => { const f = bucket.file(path); const [there] = await f.exists(); return there ? (await f.getMetadata())[0] : null; },
    open: path => bucket.file(path),
    linkSecret: secret,
    linkBase: 'https://europe-west1-sleepy-5c962.cloudfunctions.net/passportFile',
  };
}

const agentOf = req => (req && req.headers && req.headers['user-agent']) || '';

function registerCloudFunctions() {
  const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
  const { defineSecret } = require('firebase-functions/params');
  const SECRET = defineSecret('GUEST_PROOF_SECRET');
  const base = { region: 'europe-west1', secrets: [SECRET], maxInstances: 5 };

  const passportUpload = onCall({ ...base, timeoutSeconds: 60, memory: '512MiB' }, async request => {
    try {
      return await runPassportUpload(liveCtx(SECRET.value()), request.data || {}, { ip: api.clientIp(request) });
    } catch (err) {
      console.error('[passportUpload]', err && err.message);
      throw new HttpsError('internal', 'Upload failed');
    }
  });

  const passportLink = onCall({ ...base, timeoutSeconds: 30 }, async request => {
    try {
      return await runPassportLink(liveCtx(SECRET.value()), request.data || {}, request.auth, { ip: api.clientIp(request), agent: agentOf(request.rawRequest) });
    } catch (err) {
      if (err.code === 'permission-denied') throw new HttpsError('permission-denied', err.message);
      console.error('[passportLink]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });

  const passportFile = onRequest({ ...base, timeoutSeconds: 60 }, async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
    const path = req.method === 'GET' ? readLink(SECRET.value(), String(req.query.t || '')) : '';
    if (!path) { res.status(403).send('This link has expired. Open the photo again from the admin.'); return; }
    try {
      const ctx = liveCtx(SECRET.value());
      const info = await ctx.fileInfo(path);
      if (!info) { res.status(404).send('Not found'); return; }
      await ctx.addDocData(LOG, { action: 'view', path, ip: api.clientIp({ rawRequest: req }), agent: String(agentOf(req)).slice(0, 200), at: ctx.serverTimestamp() });
      res.set({ 'Content-Type': info.contentType || 'application/octet-stream', 'Content-Disposition': 'inline' });
      ctx.open(path).createReadStream().on('error', () => res.destroy()).pipe(res);
    } catch (err) {
      console.error('[passportFile]', err && err.message);
      res.status(500).send('Could not open the file');
    }
  });

  return { passportUpload, passportLink, passportFile };
}

module.exports = { runPassportUpload, runPassportLink, readLink, makeLink, sniff, registerCloudFunctions, MAX_BYTES };
