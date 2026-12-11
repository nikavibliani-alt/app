'use strict';
// The quarter-hourly watch: what it alerts on, and that it does not repeat itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const W = require('../controllers/securityWatch');

const NOW = Date.parse('2026-12-12T10:00:00Z');
function make(over = {}) {
  const sent = [];
  let state = {};
  return {
    sent,
    now: () => over.now || NOW,
    readsSince: async () => over.reads || 20000,
    refusedSince: async () => over.refused || 0,
    passportReadsSince: async () => over.files || [],
    foundSince: async () => over.found || [],
    readState: async () => state,
    writeState: async s => { state = s; },
    push: async p => sent.push(p),
  };
}
const found = (n, address) => Array.from({ length: n }, (_, i) => ({ booking: 'b' + i, address: address || 'a' + i }));

test('a normal quarter hour is silent', async () => {
  const ctx = make({ found: found(5), reads: 90000, refused: 20 });
  await W.runSecurityWatch(ctx);
  assert.deepEqual(ctx.sent, []);
});

test('mass reading, strangers being refused, and many bookings found each raise their own alert', async () => {
  const ctx = make({ reads: 200000, refused: 150, found: found(13) });
  await W.runSecurityWatch(ctx);
  assert.deepEqual(ctx.sent.map(p => p.tag.split('-')[1]).sort(), ['reads', 'refused', 'searches']);
});

test('one visitor finding five different bookings is reported even when the total is small', async () => {
  const ctx = make({ found: found(5, 'same') });
  await W.runSecurityWatch(ctx);
  assert.equal(ctx.sent.length, 1);
  const twice = make({ found: [...found(1, 'same'), ...found(1, 'same')] });
  await W.runSecurityWatch(twice);
  assert.deepEqual(twice.sent, []);   // the same booking again is not a second booking
});

test('a passport file read outside the app is alerted once per read', async () => {
  const ctx = make({ files: [{ id: 'log1', who: 'someone' }] });
  await W.runSecurityWatch(ctx);
  await W.runSecurityWatch(ctx);
  assert.equal(ctx.sent.length, 1);
});

test('the same alert is not repeated within an hour, and returns after it', async () => {
  const ctx = make({ reads: 200000 });
  await W.runSecurityWatch(ctx);
  await W.runSecurityWatch(ctx);
  assert.equal(ctx.sent.length, 1);
  ctx.now = () => NOW + 61 * 60 * 1000;
  await W.runSecurityWatch(ctx);
  assert.equal(ctx.sent.length, 2);
});

test('a check that cannot run is reported, and the others still run', async () => {
  const ctx = make({ found: found(13) });
  ctx.readsSince = async () => { throw new Error('no permission'); };
  await W.runSecurityWatch(ctx);
  assert.deepEqual(ctx.sent.map(p => p.tag.split('-')[1]).sort(), ['broken', 'searches']);
});
