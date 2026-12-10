'use strict';
// Passports: only a guest of a current booking adds one; only the signed-in admin opens one, by a link that expires.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runPassportUpload, runPassportLink, readLink, MAX_BYTES } = require('../controllers/passport');
const proof = require('../lib/guest-proof');

const SECRET = 'test-secret';
const NOW = { today: '2026-10-12' };
const A = 'a'.repeat(32);
const C = 'c'.repeat(32);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 1)]);
const PDF = Buffer.from('%PDF-1.7\n' + 'x'.repeat(60));
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(60, 1)]);
const OWNER = { token: { email: 'nikavibliani@gmail.com', email_verified: true } };

const seed = () => ({
  'reservations/1': { reservationNumber: '100000001_001', roomCode: '6-1', checkin: '2026-10-12', checkout: '2026-10-15', status: 'OK' },
  'reservations/2': { reservationNumber: '100000002_001', roomCode: '6-2', checkin: '2026-09-01', checkout: '2026-09-03', status: 'OK' },
  'reservations/3': { reservationNumber: '100000003_001', roomCode: '6-3', checkin: '2026-10-20', checkout: '2026-10-22', status: 'CANCELLED' },
  ['checkin_guests/' + A]: { matchedReservationId: '100000001_001' },
  ['checkin_guests/' + C]: { matchedReservationId: '100000001_001', companionGuest: true },
});

function fakeCtx(docs = seed()) {
  const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
  const files = new Map();
  const log = [];
  const counts = {};
  return {
    files, log,
    testClock: NOW,
    getGuest: async id => (docs['checkin_guests/' + id] ? { id, ...docs['checkin_guests/' + id] } : null),
    listReservationsByNumberPrefix: async b => col('reservations').filter(r => r.reservationNumber.startsWith(b)),
    rateLimit: async (key, max) => { counts[key] = (counts[key] || 0) + 1; return counts[key] > max; },
    verifyProof: t => proof.verify(SECRET, t),
    saveFile: async (path, buf, type) => { assert.ok(!files.has(path), 'never overwritten'); files.set(path, { buf, type }); },
    fileInfo: async path => (files.has(path) ? { contentType: files.get(path).type } : null),
    addDocData: async (c, d) => { log.push({ c, ...d }); return 'x'; },
    serverTimestamp: () => 'T',
    linkSecret: SECRET,
    linkBase: 'https://example.test/passportFile',
  };
}
const found = bases => proof.sign(SECRET, { bases });
const upload = (ctx, over = {}, buf = JPG) => runPassportUpload(ctx, { proof: found(['100000001']), data: buf.toString('base64'), ...over }, { ip: '1.1.1.1' });

test('a guest who found a current booking, or holds its personal link, can add a photo or PDF', async () => {
  for (const [buf, type] of [[JPG, 'image/jpeg'], [PNG, 'image/png'], [PDF, 'application/pdf'], [HEIC, 'image/heic']]) {
    const ctx = fakeCtx();
    const r = await upload(ctx, {}, buf);
    assert.equal(r.ok, true, type + ' ' + JSON.stringify(r));
    assert.match(r.path, /^passport_uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    assert.equal(ctx.files.get(r.path).type, type);
    assert.deepEqual([ctx.log[0].c, ctx.log[0].action], ['passport_views', 'upload']);
  }
  const ctx = fakeCtx();
  assert.equal((await upload(ctx, { proof: '', guestToken: A })).ok, true);
});

test('nobody else can add one', async () => {
  const cases = [
    ['no proof at all', { proof: '' }],
    ['a made-up proof', { proof: 'abc.def' }],
    ['a booking that ended', { proof: found(['100000002']) }],
    ['a cancelled booking', { proof: found(['100000003']) }],
    ['an unknown personal link', { proof: '', guestToken: 'b'.repeat(32) }],
    ['a companion (no passport asked of them)', { proof: '', guestToken: C }],
  ];
  for (const [name, over] of cases) {
    const ctx = fakeCtx();
    const r = await upload(ctx, over);
    assert.equal(r.ok, false, name);
    assert.equal(ctx.files.size, 0, name);
  }
});

test('only images and PDF, within the size limit, a few per booking per day', async () => {
  const ctx = fakeCtx();
  assert.equal((await upload(ctx, {}, Buffer.from('<html><script>alert(1)</script></html>'.repeat(3)))).errorCode, 'BAD_TYPE');
  assert.equal((await upload(ctx, {}, Buffer.from('MZ' + 'x'.repeat(100)))).errorCode, 'BAD_TYPE');
  assert.equal((await upload(ctx, {}, Buffer.concat([JPG, Buffer.alloc(MAX_BYTES)]))).errorCode, 'TOO_LARGE');
  assert.equal(ctx.files.size, 0);
  let ok = 0;
  for (let i = 0; i < 12; i++) if ((await upload(ctx)).ok) ok++;
  assert.equal(ok, 8);
});

test('only the admin gets a link; it opens that one file, expires in two minutes and is recorded', async () => {
  const ctx = fakeCtx();
  const { path } = await upload(ctx);
  for (const auth of [undefined, { token: { email: 'someone@gmail.com', email_verified: true } }, { token: { email: 'nikavibliani@gmail.com', email_verified: false } }]) {
    await assert.rejects(runPassportLink(ctx, { path }, auth, {}), e => e.code === 'permission-denied');
  }
  const r = await runPassportLink(ctx, { path, guestId: A }, OWNER, { ip: '2.2.2.2' });
  assert.equal(r.ok, true);
  assert.equal(r.contentType, 'image/jpeg');
  const t = new URL(r.url).searchParams.get('t');
  assert.equal(readLink(SECRET, t), path);
  assert.equal(readLink(SECRET, t, Date.now() + 3 * 60 * 1000), '', 'expired');
  assert.equal(readLink(SECRET, t.slice(0, -2) + 'zz'), '', 'tampered');
  assert.equal(readLink(SECRET, found(['100000001'])), '', 'a booking proof is not a link');
  const seen = ctx.log.filter(x => x.action === 'link');
  assert.deepEqual([seen.length, seen[0].by, seen[0].path, seen[0].guestId, seen[0].ip], [1, 'nikavibliani@gmail.com', path, A, '2.2.2.2']);
});

test('a link is only ever made for a file in the passport folder', async () => {
  const ctx = fakeCtx();
  for (const path of ['', 'hk_ready/a/b', 'passport_uploads/../secrets', 'https://evil.example/x', 'passport_uploads/nope/nope']) {
    const r = await runPassportLink(ctx, { path }, OWNER, {});
    assert.equal(r.ok, false, path);
  }
});
