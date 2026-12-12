'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('./qrWatch');

const MIN = 60 * 1000;
const NOW = Date.UTC(2026, 11, 13, 8, 0);
const ago = (h, m = 0) => NOW - (h * 60 + m) * MIN;
const log = { warn() {} };
const state = (fs, rtdb) => Q.readQrState({ readFirestore: async () => { if (fs instanceof Error) throw fs; return fs; }, readRtdb: async () => { if (rtdb instanceof Error) throw rtdb; return rtdb; }, nowMs: NOW, log });

test('stale only after 24 h 31 min, by the newer of the two stores', async () => {
  assert.equal((await state(String(ago(24, 30)), String(ago(24, 30)))).stale, false);
  assert.equal((await state(String(ago(24, 32)), String(ago(24, 32)))).stale, true);
  assert.equal((await state(String(ago(30)), String(ago(1)))).stale, false, 'the phone app wrote one store, the sync has not run yet');
  assert.equal((await state({ toMillis: () => ago(2) }, String(ago(30)))).ageMs, 120 * MIN, 'a Firestore timestamp (saved by hand in the admin)');
});

test('a store that cannot be read is never a false alarm', async () => {
  assert.equal((await state(String(ago(24, 40)), new Error('down'))).stale, false);
  assert.equal((await state(String(ago(25, 40)), new Error('down'))).stale, true);
  assert.deepEqual(await state(new Error('down'), undefined), { updatedAtMs: null, ageMs: null, stale: false });
  const slow = await Q.readQrState({ readFirestore: () => new Promise(() => {}), readRtdb: async () => String(ago(1)), nowMs: NOW, timeoutMs: 20, log });
  assert.equal(slow.stale, false);
});

test('the check is planned for the minute the code gets too old', async () => {
  assert.equal(Q.dueSoonSeconds(await state(String(ago(24, 21)), String(ago(24, 21)))), 605);
  assert.equal(Q.dueSoonSeconds(await state(String(ago(20)), String(ago(20)))), null);
  assert.equal(Q.dueSoonSeconds(await state(String(ago(25)), String(ago(25)))), null, 'already stale: alerted now');
});

test('the alert: plain words, no code, one key per stale period', () => {
  const a = Q.qrAlert({ ageMs: (24 * 60 + 35) * MIN });
  assert.equal(a.push.title, 'URGENT: QR code not updated');
  assert.equal(a.whatsapp.issue, 'URGENT, the QR code has not been updated for 24 h 35 min. Guests may not be able to open the black door and the elevator.');
  assert.doesNotMatch(JSON.stringify(a), /!|[—–]/);
  assert.equal(Q.staleKey(5), Q.staleKey(5));
  assert.notEqual(Q.staleKey(5), Q.staleKey(6));
});
