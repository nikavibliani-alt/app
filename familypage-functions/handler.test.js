'use strict';
// node --test. Invented keys and codes only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createHandler } = require('./handler');

const KEY = 'A'.repeat(20) + 'b_-9'.repeat(5) + 'xyz';   // 43 characters
const OTHER = 'B'.repeat(43);
const CODE = { display_code: '123#', qr_code: '987654', updatedAt: '1798000000000', source: 'manual', lastCode: '123#', secretNote: 'no' };

function world(over = {}) {
  const w = { time: 1800000000000, opened: 0, keyReads: 0, codeReads: 0 };
  w.handle = createHandler({
    readKey: async () => { w.keyReads += 1; return 'key' in over ? over.key : KEY; },
    readElevator: async () => { w.codeReads += 1; if (over.codeFails) throw new Error('down'); return 'data' in over ? over.data : CODE; },
    noteOpened: async () => { w.opened += 1; if (over.noteFails) throw new Error('no'); },
    now: () => w.time,
  });
  return w;
}

async function call(w, { method = 'POST', body = KEY, ip = '203.0.113.7', forwarded } = {}) {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
  res.status = (s) => { res.statusCode = s; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => { res.body = ''; return res; };
  await w.handle({ method, rawBody: body == null ? undefined : Buffer.from(body), headers: { 'x-forwarded-for': forwarded || ip }, ip: '169.254.1.1' }, res);
  return res;
}

const empty404 = (res) => { assert.equal(res.statusCode, 404); assert.equal(res.body, ''); };

test('the right key gets exactly three fields', async () => {
  const res = await call(world());
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { code: '123#', qr: '987654', updatedAt: 1798000000000 });
});

test('a wrong key gets an empty 404 and the elevator code is not even read', async () => {
  const w = world();
  empty404(await call(w, { body: OTHER }));
  assert.equal(w.codeReads, 0);
});

test('anything that is not exactly a key gets an empty 404 without touching the database', async () => {
  const w = world();
  for (const body of ['', null, 'short', `${KEY}x`, `${KEY}\n`, ` ${KEY.slice(1)}`, `{"k":"${KEY}"}`, `k=${KEY}`, '../'.repeat(14) + 'a', 'A'.repeat(100000)]) {
    empty404(await call(w, { body, ip: `198.51.100.${Math.floor(Math.random() * 250)}` }));
  }
  assert.equal(w.keyReads, 0);
});

test('only POST does anything', async () => {
  const w = world();
  for (const method of ['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH']) empty404(await call(w, { method }));
  assert.equal(w.keyReads, 0);
});

test('no link made yet: every key is wrong', async () => {
  empty404(await call(world({ key: null })));
  empty404(await call(world({ key: '' })));
});

test('nothing is cached, nothing is indexed, on success and on refusal', async () => {
  for (const res of [await call(world()), await call(world(), { body: OTHER }), await call(world(), { method: 'GET' })]) {
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal(res.headers['access-control-allow-origin'], '*');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
});

test('ten wrong tries lock that address for ten minutes, even with the right key', async () => {
  const w = world();
  for (let i = 0; i < 10; i++) empty404(await call(w, { body: OTHER }));
  const reads = w.keyReads;
  empty404(await call(w));
  assert.equal(w.keyReads, reads);
  assert.equal((await call(w, { ip: '203.0.113.99' })).statusCode, 200, 'another address is not affected');
  w.time += 10 * 60 * 1000 + 1;
  assert.equal((await call(w)).statusCode, 200);
});

test('nine wrong tries do not lock, and the address is the one Google adds at the end', async () => {
  const w = world();
  for (let i = 0; i < 9; i++) await call(w, { body: OTHER, forwarded: `10.0.0.${i}, 203.0.113.7` });
  assert.equal((await call(w, { forwarded: 'x, 203.0.113.7' })).statusCode, 200);
  await call(w, { body: OTHER, forwarded: 'made-up, 203.0.113.7' });
  empty404(await call(w, { forwarded: 'something else, 203.0.113.7' }));
});

test('the list of addresses cannot grow without limit', async () => {
  const w = world();
  for (let i = 0; i < 10; i++) await call(w, { body: OTHER, ip: '203.0.113.7' });
  for (let i = 0; i < 6000; i++) await call(w, { body: 'no', ip: `2001:db8::${i.toString(16)}` });
  assert.ok(w.handle.tracked() <= 5000, String(w.handle.tracked()));
});

test('odd data in the open elevator database is cut down to the three fields', async () => {
  const res = await call(world({ data: { code: 5551, qrCode: 'q'.repeat(5000), updatedAt: 'soon', extra: { a: 1 } } }));
  assert.deepEqual(Object.keys(res.body), ['code', 'qr', 'updatedAt']);
  assert.equal(res.body.code, '5551');
  assert.equal(res.body.qr.length, 300);
  assert.equal(res.body.updatedAt, null);
  const obj = await call(world({ data: { display_code: { evil: true }, qr_code: ['x'], lastCode: '7', updatedAt: -1 } }));
  assert.deepEqual(obj.body, { code: '7', qr: '', updatedAt: null });
});

test('no code to show, or the code cannot be read: an empty 503, not a 404', async () => {
  for (const w of [world({ data: null }), world({ data: {} }), world({ codeFails: true })]) {
    const res = await call(w);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body, '');
  }
});

test('opening is noted at most once every ten minutes, and a failed note does not stop the page', async () => {
  const w = world();
  await call(w); await call(w); await call(w);
  assert.equal(w.opened, 1);
  w.time += 10 * 60 * 1000 + 1;
  await call(w);
  assert.equal(w.opened, 2);
  assert.equal((await call(world({ noteFails: true }))).statusCode, 200);
});

test('this folder uses nothing from the rest of the system', () => {
  const allowed = ['node:crypto', 'firebase-functions/v2/https', 'firebase-admin/app', 'firebase-admin/firestore', './handler'];
  for (const file of ['index.js', 'handler.js']) {
    const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
    for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.ok(allowed.includes(m[1]), `${file} requires ${m[1]}`);
    for (const word of ['defineSecret', 'secrets:', 'getAuth', 'getStorage', 'getDatabase', "collection('reservations", "collection('guests", 'process.env']) {
      assert.ok(!text.includes(word), `${file} contains ${word}`);
    }
  }
  assert.deepEqual(Object.keys(require('./package.json').dependencies).sort(), ['firebase-admin', 'firebase-functions']);
});

test('the function runs as its own account, on its own database, and is the only export', () => {
  const text = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.match(text, /serviceAccount: 'familypage@sleepy-5c962\.iam\.gserviceaccount\.com'/);
  assert.match(text, /const DATABASE = 'familypage'/);
  assert.deepEqual([...text.matchAll(/exports\.(\w+)/g)].map((m) => m[1]), ['familypage']);
});

test('a burst of wrong tries at once cannot slip past the limit', async () => {
  const w = world();
  await Promise.all(Array.from({ length: 80 }, () => call(w, { body: OTHER })));
  assert.ok(w.keyReads <= 10, `the key was read ${w.keyReads} times`);
  empty404(await call(w));
});

test('a new link opened right after the old one is still noted', async () => {
  const over = { key: KEY };
  const w = world(over);
  await call(w);
  over.key = OTHER;
  await call(w, { body: OTHER });
  assert.equal(w.opened, 2);
});

test('an update time saved as a database timestamp is still understood', async () => {
  const a = await call(world({ data: { code: '1', updatedAt: { _seconds: 1798000000, _nanoseconds: 500000000 } } }));
  assert.equal(a.body.updatedAt, 1798000000500);
  const b = await call(world({ data: { code: '1', updatedAt: { seconds: 1798000000 } } }));
  assert.equal(b.body.updatedAt, 1798000000000);
});

test('the family database has its own settings file, and the main one lists one database', () => {
  const fs = require('node:fs');
  const root = (f) => JSON.parse(fs.readFileSync(require('node:path').join(__dirname, '..', f), 'utf8'));
  const main = root('firebase.json');
  assert.equal(Array.isArray(main.firestore), false, 'two databases here make local rule tests pass for anyone');
  assert.ok(main.hosting.ignore.includes('firebase.familypage.json'), 'the website must not publish it');
  assert.equal(root('firebase.familypage.json').firestore.database, 'familypage');
});
