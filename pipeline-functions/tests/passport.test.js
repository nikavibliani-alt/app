'use strict';
// Passports: encrypted when saved; only the owner's own Google sign-in opens one, and every try is written down.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const P = require('../controllers/passport');
const { runSealExisting } = require('../controllers/passportSealExisting');
const seals = require('../lib/photo-seal');
const images = require('../lib/passport-image');
const keep = require('../lib/passport-retention');
const { isPassportOwner } = require('../lib/passport-owner');
const proof = require('../lib/guest-proof');

const SECRET = 'test-secret';
const KEY = crypto.randomBytes(32);
const TODAY = '2026-10-12';
const NOW = Date.parse(TODAY + 'T08:00:00Z');
const A = 'a'.repeat(32);
const C = 'c'.repeat(32);
const DEVICE = 'device-aaaaaaaa';

const google = (email, over = {}) => ({ email, email_verified: true, firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['1000'] } }, ...over });
const OWNER = google('nikavibliani@gmail.com');
const TOKENS = {
  owner: OWNER,
  colleague: google('someone@gmail.com'),
  unverified: google('nikavibliani@gmail.com', { email_verified: false }),
  forged: google('nikavibliani@gmail.com', { firebase: { sign_in_provider: 'custom', identities: {} } }),
  password: google('nikavibliani@gmail.com', { firebase: { sign_in_provider: 'password', identities: {} } }),
};

const seed = () => ({
  'reservations/1': { reservationNumber: '100000001_001', checkin: '2026-10-12', checkout: '2026-10-15', status: 'OK' },
  'reservations/2': { reservationNumber: '100000002_001', checkin: '2026-05-01', checkout: '2026-05-03', status: 'OK' },
  'reservations/3': { reservationNumber: '100000003_001', checkin: '2026-10-20', checkout: '2026-10-22', status: 'CANCELLED' },
  ['checkin_guests/' + A]: { matchedReservationId: '100000001_001' },
  ['checkin_guests/' + C]: { matchedReservationId: '100000001_001', companionGuest: true },
});

function fakeCtx({ docs = seed(), key = KEY } = {}) {
  const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
  const files = new Map();
  const log = [];
  const pushes = [];
  const other = {};
  const counts = {};
  let generation = 0;
  const put = (path, buf, metadata) => files.set(path, { buf: Buffer.from(buf), metadata: { ...metadata }, contentType: 'application/octet-stream', timeCreated: TODAY + 'T00:00:00Z', generation: ++generation });
  const ctx = {
    files, log, pushes, other, docs,
    today: () => TODAY,
    now: () => NOW,
    photoKey: () => key,
    clean: async (buf, type) => ({ data: Buffer.concat([Buffer.from('CLEAN:'), buf]), type: type === 'application/pdf' ? type : 'image/jpeg' }),
    watermark: async (buf, type, label) => ({ data: Buffer.concat([Buffer.from(label + '|'), buf]), type }),
    getGuest: async id => (docs['checkin_guests/' + id] ? { id, ...docs['checkin_guests/' + id] } : null),
    listReservationsByNumberPrefix: async b => col('reservations').filter(r => r.reservationNumber.startsWith(b)),
    rateLimit: async (k, max) => { counts[k] = (counts[k] || 0) + 1; return counts[k] > max; },
    verifyProof: t => proof.verify(SECRET, t),
    saveFile: async (path, buf, metadata) => { assert.ok(!files.has(path), 'never overwritten'); put(path, buf, metadata); },
    replaceFile: async (path, buf, metadata, gen) => { assert.equal(files.get(path).generation, gen, 'only if unchanged'); put(path, buf, metadata); },
    readFile: async path => Buffer.from(files.get(path).buf),
    fileInfo: async path => (files.has(path) ? { ...files.get(path) } : null),
    listFiles: async prefix => [...files].filter(([p]) => p.startsWith(prefix)).map(([name, f]) => ({ name, ...f })),
    deleteFile: async path => { files.delete(path); },
    guestsByPassport: async path => col('checkin_guests').filter(g => g.passportUrl === path),
    passportGuests: async () => col('checkin_guests').filter(g => g.passportUrl),
    heldGuests: async () => col('checkin_guests').filter(g => g.passportHold === true),
    softDeleted: [], state: {},
    listSoftDeleted: async prefix => ctx.softDeleted.filter(f => f.name.startsWith(prefix)),
    readState: async () => ({ ...ctx.state }),
    writeState: async patch => { Object.assign(ctx.state, patch); },
    updateGuest: async (id, patch) => Object.assign(docs['checkin_guests/' + id], patch),
    addDocData: async (c, d) => { if (c === 'passport_log') log.push({ ...d }); else (other[c] = other[c] || []).push({ ...d }); return 'x'; },
    logWhere: async (field, value) => log.filter(r => r[field] === value),
    logSince: async ms => log.filter(r => r.ms >= ms),
    deleteLogBefore: async () => 0,
    uploadLog: async () => [],
    verifyIdToken: async t => { if (!TOKENS[t]) throw new Error('bad token'); return TOKENS[t]; },
    push: async p => { pushes.push(p); },
    anonStatus: async () => 403,
  };
  return ctx;
}

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 1)]);
const PDF = Buffer.from('%PDF-1.7\n' + 'x'.repeat(60));
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(60, 1)]);
const found = bases => proof.sign(SECRET, { bases });
const upload = (ctx, over = {}, buf = JPG) => P.runPassportUpload(ctx, { proof: found(['100000001']), data: buf.toString('base64'), ...over }, { ip: '1.1.1.1' });
const view = (ctx, token, path, over = {}) => P.runPassportView(ctx, { token, path, device: DEVICE, agent: 'Safari', ip: '2.2.2.2', ...over });
const lines = (ctx, action) => ctx.log.filter(r => r.action === action);

test('encrypt and decrypt give the same bytes back, in the agreed layout', () => {
  const plain = crypto.randomBytes(5000);
  const sealed = seals.seal(KEY, plain, '100000001', 'passport');
  assert.equal(sealed.length, 12 + 16 + plain.length);
  assert.ok(!sealed.includes(plain.subarray(0, 32)), 'the stored bytes are not the photo');
  assert.ok(seals.open(KEY, sealed, '100000001', 'passport').equals(plain));
  assert.equal(seals.keyName(KEY), crypto.createHash('sha256').update(KEY).digest('hex').slice(0, 8));
});

test('a wrong booking, kind or key, or one changed byte, does not open', () => {
  const sealed = seals.seal(KEY, Buffer.from('a passport'), '100000001', 'passport');
  assert.throws(() => seals.open(KEY, sealed, '100000002', 'passport'));
  assert.throws(() => seals.open(KEY, sealed, '100000001', 'other'));
  assert.throws(() => seals.open(crypto.randomBytes(32), sealed, '100000001', 'passport'));
  for (const at of [0, 15, sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[at] ^= 1;
    assert.throws(() => seals.open(KEY, changed, '100000001', 'passport'), 'byte ' + at);
  }
});

test('only 32 bytes of base64 count as a key', () => {
  assert.ok(seals.keyFrom(KEY.toString('base64') + '\n').equals(KEY));
  for (const bad of ['', undefined, 'abc', crypto.randomBytes(16).toString('base64')]) assert.equal(seals.keyFrom(bad), null);
});

test('a guest of a current booking adds a photo or PDF; what is stored is encrypted, never the photo', async () => {
  for (const [buf, type] of [[JPG, 'image/jpeg'], [PNG, 'image/jpeg'], [HEIC, 'image/jpeg'], [PDF, 'application/pdf']]) {
    const ctx = fakeCtx();
    const r = await upload(ctx, {}, buf);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.path, /^passport_uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    const stored = ctx.files.get(r.path);
    assert.deepEqual(stored.metadata, { sealed: 'v1', keyName: seals.keyName(KEY), bookingId: '100000001', kind: 'passport', origType: type });
    assert.ok(!stored.buf.includes(buf.subarray(0, 16)), 'not the photo');
    assert.ok(seals.open(KEY, stored.buf, '100000001', 'passport').equals(Buffer.concat([Buffer.from('CLEAN:'), buf])), 'the cleaned version');
    assert.equal(lines(ctx, 'upload').length, 1);
  }
  assert.equal((await upload(fakeCtx(), { proof: '', guestToken: A })).ok, true);
});

test('without the key nothing is accepted and nothing is saved', async () => {
  const ctx = fakeCtx({ key: null });
  const r = await upload(ctx);
  assert.deepEqual([r.ok, r.errorCode, r.message], [false, 'UNAVAILABLE', "Photos can't be sent right now"]);
  assert.equal(ctx.files.size, 0);
});

test('nobody else can add one; only photos and PDFs within 10 MB', async () => {
  for (const [name, over] of [['no proof', { proof: '' }], ['made-up proof', { proof: 'abc.def' }], ['ended booking', { proof: found(['100000002']) }],
    ['cancelled booking', { proof: found(['100000003']) }], ['unknown link', { proof: '', guestToken: 'b'.repeat(32) }], ['companion', { proof: '', guestToken: C }]]) {
    const ctx = fakeCtx();
    assert.equal((await upload(ctx, over)).ok, false, name);
    assert.equal(ctx.files.size, 0, name);
  }
  const ctx = fakeCtx();
  for (const bad of ['<html>'.repeat(10), 'MZ' + 'x'.repeat(100), 'RIFF0000WEBP' + 'x'.repeat(40)]) assert.equal((await upload(ctx, {}, Buffer.from(bad))).errorCode, 'BAD_TYPE');
  assert.equal((await upload(ctx, {}, Buffer.concat([JPG, Buffer.alloc(P.MAX_BYTES)]))).errorCode, 'TOO_LARGE');
  assert.equal(ctx.files.size, 0);
});

test('any account but the owner is refused, written down and reported', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  const tries = [['', 401, 'no sign-in'], ['nonsense', 401, 'sign-in not valid'], ['colleague', 403, 'not the owner account'],
    ['unverified', 403, 'not the owner account'], ['forged', 403, 'not the owner account'], ['password', 403, 'not the owner account']];
  for (const [token, status, reason] of tries) {
    const out = await view(ctx, token, path);
    assert.equal(out.status, status, token || '(none)');
    assert.equal(out.data, undefined);
    assert.equal(lines(ctx, 'refused').at(-1).reason, reason);
  }
  assert.equal(lines(ctx, 'refused').length, tries.length);
  assert.equal(lines(ctx, 'open').length, 0);
  assert.ok(ctx.pushes.length >= 1 && ctx.pushes.every(p => p.title === 'Passport access refused'));
});

test('once the exact Google account is pinned, another Google identity with the same email is refused', () => {
  const pin = crypto.createHash('sha256').update('1000').digest('hex');
  assert.equal(isPassportOwner(OWNER, pin), true);
  assert.equal(isPassportOwner(google('nikavibliani@gmail.com', { firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['2000'] } } }), pin), false);
});

test('each opening shows a watermarked picture, adds one log line and sends a push', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  const out = await view(ctx, 'owner', path);
  assert.equal(out.status, 200);
  assert.equal(out.type, 'image/jpeg');
  assert.ok(out.data.toString().startsWith(`Maxela check-in only - ${TODAY}|CLEAN:`));
  const opens = lines(ctx, 'open');
  assert.equal(opens.length, 1);
  assert.deepEqual([opens[0].booking, opens[0].email, opens[0].device, opens[0].ms], ['100000001', 'nikavibliani@gmail.com', DEVICE, NOW]);
  assert.deepEqual(ctx.pushes.map(p => p.title), ['Passport opened', 'Passport opened from a new device']);
  await view(ctx, 'owner', path);
  assert.equal(lines(ctx, 'open').length, 2);
  assert.deepEqual(ctx.pushes.slice(2).map(p => p.title), ['Passport opened'], 'a known device raises no alarm');
});

test('more than five openings in ten minutes raise one alarm', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  for (let i = 0; i < 8; i++) await view(ctx, 'owner', path);
  assert.equal(ctx.pushes.filter(p => p.title === 'Many passports opened').length, 1);
  assert.equal(ctx.pushes.filter(p => p.title === 'Passport opened').length, 8);
});

test('if the opening cannot be written down, no picture leaves', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  ctx.addDocData = async () => { throw new Error('database down'); };
  await assert.rejects(view(ctx, 'owner', path));
});

test('a stored file moved under another booking does not open', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  ctx.files.get(path).metadata.bookingId = '100000002';
  await assert.rejects(view(ctx, 'owner', path));
});

test('the info for the admin counts openings; only the owner gets it', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  await assert.rejects(P.runPassportInfo(ctx, { paths: [path] }, { token: TOKENS.colleague }), e => e.code === 'permission-denied');
  let info = (await P.runPassportInfo(ctx, { paths: [path] }, { token: OWNER })).photos[path];
  assert.deepEqual([info.opened, info.until, info.due], [0, '2027-02-12', false]);
  await view(ctx, 'owner', path);
  info = (await P.runPassportInfo(ctx, { paths: [path] }, { token: OWNER })).photos[path];
  assert.deepEqual([info.opened, info.lastMs], [1, NOW]);
});

test('kept 120 days after check-out; the upload date only when no booking is known', () => {
  assert.equal(keep.keepUntil({ checkouts: ['2026-05-03', '2026-05-01'], uploaded: '2026-10-01' }), '2026-08-31');
  assert.equal(keep.keepUntil({ uploaded: '2026-10-12T09:00:00Z' }), '2027-02-09');
  assert.equal(keep.keepUntil({}), '');
  assert.equal(keep.isDue('2026-08-31', '2026-08-31'), false);
  assert.equal(keep.isDue('2026-08-31', '2026-09-01'), true);
  assert.equal(keep.isDue('', TODAY), false);
});

test('deleting on request works only past the date, and clears the booking record', async () => {
  const docs = seed();
  const ctx = fakeCtx({ docs });
  const { path: current } = await upload(ctx);
  const old = 'passport_uploads/oldfile11111/file11111111';
  await ctx.saveFile(old, Buffer.from('x'), { sealed: 'v1', bookingId: '100000002', kind: 'passport' });
  docs['checkin_guests/old'] = { passportUrl: old, matchedReservationId: '100000002_001' };
  await assert.rejects(P.runPassportDelete(ctx, { path: old }, { token: TOKENS.colleague }), e => e.code === 'permission-denied');
  assert.equal((await P.runPassportDelete(ctx, { path: current }, { token: OWNER })).errorCode, 'TOO_EARLY');
  assert.equal((await P.runPassportDelete(ctx, { path: old }, { token: OWNER })).ok, true);
  assert.equal(ctx.files.has(old), false);
  assert.equal(ctx.files.has(current), true);
  assert.deepEqual([docs['checkin_guests/old'].passportUrl, docs['checkin_guests/old'].passportDeletedAt], ['', TODAY]);
  assert.equal(lines(ctx, 'delete').length, 1);
});

test('the daily cleanup only counts until deletion is switched on', async () => {
  assert.equal(P.DELETE_ENABLED, false);
  const ctx = fakeCtx();
  await upload(ctx);
  const old = 'passport_uploads/oldfile11111/file11111111';
  await ctx.saveFile(old, Buffer.from('x'), { sealed: 'v1', bookingId: '100000002' });
  let r = await P.runPassportCleanup(ctx);
  assert.deepEqual([r.total, r.due, r.deleted, ctx.files.size], [2, 1, 0, 2]);
  r = await P.runPassportCleanup(ctx, { enabled: true });
  assert.deepEqual([r.deleted, ctx.files.size, ctx.files.has(old)], [1, 1, false]);
});

test('a photo on hold is neither cleaned up nor deleted on request', async () => {
  const docs = seed();
  const ctx = fakeCtx({ docs });
  const old = 'passport_uploads/oldfile11111/file11111111';
  await ctx.saveFile(old, Buffer.from('x'), { sealed: 'v1', bookingId: '100000002' });
  docs['checkin_guests/old'] = { passportUrl: old, matchedReservationId: '100000002_001', passportHold: true };
  const r = await P.runPassportCleanup(ctx, { enabled: true });
  assert.deepEqual([r.due, r.deleted, r.held], [0, 0, 1]);
  assert.equal((await P.runPassportDelete(ctx, { path: old }, { token: OWNER })).errorCode, 'ON_HOLD');
  assert.equal(ctx.files.has(old), true);
});

test('a hold on a booking covers its other files too, and a single file can be held', async () => {
  const docs = seed();
  const ctx = fakeCtx({ docs });
  const linked = 'passport_uploads/linkedfile11/file11111111';
  const retry = 'passport_uploads/retryfile111/file11111111';
  const single = 'passport_uploads/singlefile11/file11111111';
  await ctx.saveFile(linked, Buffer.from('x'), { sealed: 'v1', bookingId: '100000002' });
  await ctx.saveFile(retry, Buffer.from('y'), { sealed: 'v1', bookingId: '100000002' });
  await ctx.saveFile(single, Buffer.from('z'), { sealed: 'v1', bookingId: '100000002', hold: 'true' });
  docs['checkin_guests/old'] = { passportUrl: linked, matchedReservationId: '100000002_001', passportHold: true };
  const r = await P.runPassportCleanup(ctx, { enabled: true });
  assert.deepEqual([r.held, r.due, r.deleted, ctx.files.size], [3, 0, 0, 3]);
  const info = (await P.runPassportInfo(ctx, { paths: [retry] }, { token: OWNER })).photos[retry];
  assert.deepEqual([info.held, info.due], [true, false]);
});

test('it says once when no unencrypted copy is left in storage', async () => {
  const ctx = fakeCtx();
  await upload(ctx);
  ctx.softDeleted.push({ name: 'passport_uploads/a/b', metadata: {} });
  assert.equal((await P.runPassportSentry(ctx)).recoverableUnencrypted, 1);
  assert.equal(ctx.pushes.length, 0);
  ctx.softDeleted.length = 0;
  await P.runPassportSentry(ctx);
  await P.runPassportSentry(ctx);
  assert.deepEqual(ctx.pushes.map(p => p.title), ['No unencrypted passport copy is left']);
});

test('the outsider check stays quiet when all is locked, and raises the alarm when anything opens', async () => {
  const ctx = fakeCtx();
  await upload(ctx);
  assert.deepEqual((await P.runPassportSentry(ctx)).problems, []);
  assert.equal(ctx.pushes.length, 0);
  ctx.anonStatus = async url => (url.startsWith('https://storage.googleapis.com/sleepy') ? 200 : 403);
  await ctx.saveFile('passport_uploads/plainfile111/file11111111', JPG, {});
  const r = await P.runPassportSentry(ctx);
  assert.ok(r.problems.some(p => /opened/.test(p)) && r.problems.some(p => /not encrypted/.test(p)), r.problems.join());
  assert.equal(ctx.pushes.at(-1).title, 'Passport safety check failed');
});

test('the outsider check\'s own calls to the viewing address are refused without raising the alarm', async () => {
  const ctx = fakeCtx();
  const out = await view(ctx, '', '', { probe: P.probeMark(KEY, NOW) });
  assert.equal(out.status, 401);
  assert.equal(ctx.pushes.length, 0);
  await view(ctx, '', '', { probe: 'forged' });
  assert.equal(ctx.pushes.length, 1);
});

test('encrypting the existing files keeps every byte and leaves no readable copy', async () => {
  const docs = seed();
  const ctx = fakeCtx({ docs });
  const originals = { 'passport_uploads/aaaaaaaa1111/file11111111': JPG, 'passport_uploads/bbbbbbbb1111/file11111111': PDF, 'passport_uploads/cccccccc1111/file11111111': HEIC };
  for (const [path, buf] of Object.entries(originals)) await ctx.saveFile(path, buf, { source: 'kept' });
  docs['checkin_guests/x'] = { passportUrl: Object.keys(originals)[0], matchedReservationId: '100000001_001' };
  const r = await runSealExisting(ctx, { limit: 2 });
  assert.deepEqual([r.sealedNow, r.failed, r.left], [2, 0, 1]);
  assert.equal((await runSealExisting(ctx)).sealedNow, 1);
  for (const [i, [path, buf]] of Object.entries(originals).entries()) {
    const f = ctx.files.get(path);
    assert.equal(f.metadata.source, 'kept');
    assert.equal(f.metadata.bookingId, i === 0 ? '100000001' : 'unlinked');
    assert.ok(seals.open(KEY, f.buf, f.metadata.bookingId, 'passport').equals(buf), path);
    assert.ok(!f.buf.includes(buf.subarray(0, 16)));
  }
  assert.equal(ctx.files.get(Object.keys(originals)[2]).metadata.origType, 'image/heic');
  await assert.rejects(runSealExisting(fakeCtx({ key: null })));
});

test('pictures are turned into upright JPEGs without location or other camera data, and the watermark is drawn', async () => {
  const sharp = require('sharp');
  const original = await sharp({ create: { width: 800, height: 500, channels: 3, background: '#ffffff' } })
    .withExif({ IFD0: { Make: 'TestCamera' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '41/1 43/1 0/1' } })
    .jpeg().toBuffer();
  assert.ok((await sharp(original).metadata()).exif, 'the test picture carries camera data');
  const png = await sharp(original).png().toBuffer();
  for (const [buf, type] of [[original, 'image/jpeg'], [png, 'image/png']]) {
    const clean = await images.cleanUpload(buf, type);
    const meta = await sharp(clean.data).metadata();
    assert.deepEqual([clean.type, meta.format, meta.exif, meta.xmp, meta.iptc], ['image/jpeg', 'jpeg', undefined, undefined, undefined]);
  }
  const marked = await images.watermark(original, 'image/jpeg', 'Maxela check-in only - 2026-10-12');
  const stats = await sharp(marked.data).stats();
  assert.ok(stats.channels[0].min < 235, 'something was drawn on the white picture');
  assert.ok(stats.channels[0].mean > 235, 'and it is light');
  const tiny = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
  assert.equal((await images.watermark(tiny, 'image/jpeg', 'Maxela check-in only - 2026-10-12')).type, 'image/jpeg');
});

test('a PDF loses its document information and still gets the watermark', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]);
  doc.setAuthor('Somebody Private');
  doc.setTitle('Passport of Somebody');
  const clean = await images.cleanUpload(Buffer.from(await doc.save()), 'application/pdf');
  const out = await PDFDocument.load(clean.data, { updateMetadata: false });
  assert.deepEqual([out.getPageCount(), out.getAuthor(), out.getTitle()], [1, undefined, undefined]);
  const marked = await images.watermark(clean.data, 'application/pdf', 'Maxela check-in only - 2026-10-12');
  assert.ok(marked.data.length > clean.data.length);
});
