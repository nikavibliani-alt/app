'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cashRecordFor, newRecord, runCash, COLLECTION, cancelPatch } = require('./cashRecords');

const at = (hhmm, day = '2027-12-16') => Date.parse(`${day}T${hhmm}:00+04:00`); // Tbilisi
const EXT = { id: '009000001_2027-12-15', reservationNumber: '009000001', roomCode: '6-4', guestName: 'Anna Example Person', newCheckout: '2027-12-16', price: 170 };

function world(over = {}) {
  const w = { now: at('11:00'), r: { ...cashRecordFor(EXT, at('10:00', '2027-12-14')), id: EXT.id, ...over }, end: '2027-12-16', sent: [] };
  w.d = {
    now: () => w.now,
    log: { error() {} },
    open: async () => (['open', 'found', 'not_found'].includes(w.r.status) ? [{ ...w.r }] : []),
    claim: async (id, seen, patch) => { if (w.r.status !== seen.status || w.r.statusAtMs !== seen.statusAtMs) return false; Object.assign(w.r, patch); return true; },
    cancelled: async () => !!w.cancelled,
    stayEnd: async () => { if (w.end instanceof Error) throw w.end; return w.end; },
    alert: async (a) => { w.sent.push([a.text, a.whatsapp ? 'whatsapp+push' : 'push']); },
  };
  w.run = async (now) => { w.now = now; await runCash(w.d); return w.sent; };
  w.tap = (status, ms) => Object.assign(w.r, { status, statusBy: 'Cleaner', statusAtMs: ms });
  return w;
}

test('cashRecordFor: room, first name only, date, amount, open; browsers can never open the collection', () => {
  const r = cashRecordFor(EXT, 5);
  assert.deepEqual(r, { extensionId: EXT.id, reservationNumber: '009000001', roomCode: '6-4', guestFirstName: 'Anna', checkout: '2027-12-16', amount: 170, currency: 'GEL', status: 'open', statusBy: 'bot', statusAtMs: 5, createdAtMs: 5, history: [{ status: 'open', by: 'bot', atMs: 5 }] });
  assert.equal(cashRecordFor({ ...EXT, guestName: '' }, 5).guestFirstName, 'Guest');
  assert.match(COLLECTION, /^whatsapp_/, 'firestore.rules closes whatsapp_* to every browser');
});

test('12:00 on the checkout day: WhatsApp and push, once; 20:00 and still open: one more push, once', async () => {
  const w = world();
  assert.deepEqual(await w.run(at('11:59')), []);
  await w.run(at('12:00'));
  assert.deepEqual(w.sent, [['6-4 checked out, 170 GEL cash should be in the apartment.', 'whatsapp+push']]);
  await w.run(at('12:02'));
  await w.run(at('19:59'));
  assert.equal(w.sent.length, 1);
  await w.run(at('20:00'));
  assert.deepEqual(w.sent[1], ['6-4: 170 GEL cash is still open. Tap Collected when you have it.', 'push']);
  await w.run(at('20:02'));
  await w.run(at('12:00', '2027-12-17'));
  assert.equal(w.sent.length, 2);
});

test('the day before, and after Collected: nothing', async () => {
  assert.deepEqual(await world().run(at('12:00', '2027-12-15')), []);
  const w = world({ status: 'collected' });
  await w.run(at('12:00'));
  await w.run(at('20:00'));
  assert.deepEqual(w.sent, []);
});

test('the cleaner\'s tap: one push per tap, no 20:00 push after it', async () => {
  const w = world();
  await w.run(at('12:00'));
  w.tap('found', at('13:00'));
  await w.run(at('13:01'));
  await w.run(at('13:03'));
  assert.deepEqual(w.sent.slice(1), [['6-4: cleaner found 170 GEL', 'push']]);
  w.tap('not_found', at('13:10'));
  await w.run(at('13:11'));
  assert.deepEqual(w.sent.at(-1), ['6-4: cleaner did NOT find the cash', 'push']);
  await w.run(at('20:00'));
  assert.equal(w.sent.length, 3);
});

test('the guest stays even longer: the record moves to the new last day, no wrong "checked out"', async () => {
  const w = world();
  w.end = '2027-12-18';
  assert.deepEqual(await w.run(at('12:00')), []);
  assert.equal(w.r.checkout, '2027-12-18');
  w.end = '2027-12-18';
  await w.run(at('20:00'));
  assert.equal(w.sent.length, 0);
  await w.run(at('12:00', '2027-12-18'));
  assert.equal(w.sent.length, 1);
});

test('the runner was down at noon: sent late the same afternoon, only the 20:00 push in the evening; a failed read is tried again', async () => {
  const late = world();
  await late.run(at('16:00'));
  assert.equal(late.sent.length, 1);
  const evening = world();
  await evening.run(at('21:00'));
  assert.deepEqual(evening.sent.map((s) => s[1]), ['push']);
  const broken = world();
  broken.end = new Error('unavailable');
  assert.deepEqual(await broken.run(at('12:00')), []);
  broken.end = '2027-12-16';
  await broken.run(at('12:02'));
  assert.equal(broken.sent.length, 1);
});

test('cancelPatch: an undone extension closes its record, except cash already collected', () => {
  assert.equal(cancelPatch({ status: 'open', history: [] }, 9).status, 'cancelled');
  assert.equal(cancelPatch({ status: 'collected', history: [] }, 9), null);
  assert.equal(cancelPatch(null, 9), null);
});

test('newRecord: once per extension, and again when the night is extended after an undo', () => {
  assert.deepEqual(newRecord(undefined, EXT, 5), cashRecordFor(EXT, 5));
  assert.equal(newRecord({ status: 'open' }, EXT, 5), null);
  assert.equal(newRecord({ status: 'collected' }, EXT, 5), null);
  assert.deepEqual(newRecord({ status: 'cancelled' }, EXT, 5), cashRecordFor(EXT, 5));
});

test('a cancelled booking gets no cash reminder, and its record is closed', async () => {
  for (const now of [at('12:00'), at('20:00')]) {
    const w = world(); w.cancelled = true;
    assert.deepEqual(await w.run(now), []);
    assert.equal(w.r.status, 'cancelled');
  }
});
test('cash the cleaner already found is still reported when the booking was cancelled', async () => {
  const w = world(); w.cancelled = true; w.tap('found', at('10:30'));
  assert.deepEqual(await w.run(at('12:00')), [['6-4: cleaner found 170 GEL', 'push']]);
});
