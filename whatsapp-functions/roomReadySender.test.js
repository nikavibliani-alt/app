'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sendRoomReady, runRoomReadyMorning, unitMarkedReady } = require('./roomReadySender');

const DAY = '2027-02-10';
const at = (hm, day = DAY) => Date.parse(`${day}T${hm}:00+04:00`);
const quiet = { log() {}, error() {} };
const FORM = { name: 'Test Guest', contact: '+995 500 00 00 00', matchedReservationId: '009000001_001' };
const ARRIVAL = { reservationNumber: '009000001', roomCode: '6-2', checkin: DAY, checkout: '2027-02-13', status: 'OK2', guest: 'Test Guest' };
const LEAVING = { ...ARRIVAL, reservationNumber: '009000002', checkin: '2027-02-07', checkout: DAY, guest: 'Other Guest' };

function world(over = {}) {
  const w = { sent: [], records: [], claims: new Set(), form: FORM, meta: { messages: [{ id: 'wamid.test' }] }, ...over };
  w.deps = {
    log: quiet,
    findForm: async () => w.form,
    alreadySent: async (n) => w.records.some((r) => r.status === 'sent' && r.reservationNumber === n),
    claim: async (k) => !w.claims.has(k) && !!w.claims.add(k),
    send: async (m) => { w.sent.push(m); if (w.meta instanceof Error) throw w.meta; return w.meta; },
    record: async (r) => { w.records.push(r); },
  };
  return w;
}

test('sendRoomReady: one message with the first name, recorded as sent', async () => {
  const w = world();
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  assert.deepEqual(w.sent, [{ to: '995500000000', firstName: 'Test' }]);
  assert.deepEqual(w.records, [{ reservationNumber: '009000001', guestName: 'Test Guest', phone: '995500000000', status: 'sent', metaMessageId: 'wamid.test' }]);
});
test('sendRoomReady: the click and the 09:00 run at the same moment send once', async () => {
  const w = world();
  await Promise.all([sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps), sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps)]);
  assert.equal(w.sent.length, 1);
});
test('sendRoomReady: no form or no phone sends nothing and claims nothing', async () => {
  for (const form of [null, { ...FORM, contact: '' }]) {
    const w = world({ form });
    await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
    assert.equal(w.sent.length + w.claims.size, 0);
  }
});
test('sendRoomReady: a refused or failed send is recorded as failed and not repeated', async () => {
  for (const meta of [{ error: { code: 131026 } }, new Error('network')]) {
    const w = world({ meta });
    await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
    await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
    assert.equal(w.sent.length, 1);
    assert.deepEqual(w.records.map((r) => r.status), ['failed']);
  }
});

const mark = (hm, day, over = {}) => ({ done: true, updatedAt: { toMillis: () => at(hm, day) }, ...over });
test('unitMarkedReady: marked the day before (mirror) or early today, room free last night: ready', () => {
  assert.equal(unitMarkedReady({ mark: mark('15:00', '2027-02-08', { arrivalMirror: true }), room: [ARRIVAL], date: DAY }), true);
  assert.equal(unitMarkedReady({ mark: mark('02:10', DAY), room: [ARRIVAL], date: DAY }), true);
});
test('unitMarkedReady: someone slept there last night, so only a press made today counts', () => {
  assert.equal(unitMarkedReady({ mark: mark('15:00', '2027-02-08', { arrivalMirror: true }), room: [ARRIVAL, LEAVING], date: DAY }), false);
  assert.equal(unitMarkedReady({ mark: mark('07:40', DAY), room: [ARRIVAL, LEAVING], date: DAY }), true);
  assert.equal(unitMarkedReady({ mark: mark('00:20', DAY, { arrivalMirror: true }), room: [ARRIVAL, LEAVING], date: DAY }), false, 'a marker copied from another day');
  const own = { ...LEAVING, guest: ARRIVAL.guest };
  assert.equal(unitMarkedReady({ mark: mark('15:00', '2027-02-08', { arrivalMirror: true }), room: [ARRIVAL, own], date: DAY }), false, 'the same guest is already inside');
});
test('unitMarkedReady: cancelled stays and blocks are not guests; no mark is not ready', () => {
  const m = mark('15:00', '2027-02-08', { arrivalMirror: true });
  assert.equal(unitMarkedReady({ mark: m, room: [ARRIVAL, { ...LEAVING, status: 'CL' }, { ...LEAVING, guest: 'fake fake' }], date: DAY }), true);
  assert.equal(unitMarkedReady({ mark: { ...m, done: false }, room: [ARRIVAL], date: DAY }), false);
  assert.equal(unitMarkedReady({ mark: null, room: [ARRIVAL], date: DAY }), false);
});

const morning = async (nowMs, { arrivals = [ARRIVAL], marks = { '6-2': mark('15:00', '2027-02-08', { arrivalMirror: true }) } } = {}) => {
  const rooms = []; let reads = 0;
  await runRoomReadyMorning({ now: () => nowMs, log: quiet, arrivals: async () => { reads += 1; return arrivals; }, mark: async (r) => marks[r] || null, room: async (r) => arrivals.filter((x) => x.roomCode === r), send: async (x) => { rooms.push(`${x.roomCode} ${x.date}`); } });
  return { rooms, reads };
};
test('runRoomReadyMorning: sends from 09:00 to 09:59 on the arrival day, reads nothing at any other hour', async () => {
  for (const hm of ['09:00', '09:01', '09:59']) assert.deepEqual((await morning(at(hm))).rooms, ['6-2 2027-02-10'], hm);
  for (const hm of ['00:00', '01:21', '08:59', '10:00', '15:00', '23:48']) assert.deepEqual(await morning(at(hm)), { rooms: [], reads: 0 }, hm);
});
test('runRoomReadyMorning: not for cancelled bookings, blocks, excluded rooms or rooms not marked', async () => {
  const m = mark('02:00', DAY);
  const arrivals = [{ ...ARRIVAL, roomCode: '0-1', status: 'CANCELLED' }, { ...ARRIVAL, roomCode: '0-2', guest: 'fake fake' }, { ...ARRIVAL, roomCode: 'orb-1' }, { ...ARRIVAL, roomCode: '0-3' }, { ...ARRIVAL, roomCode: 'tab-1' }];
  assert.deepEqual((await morning(at('09:00'), { arrivals, marks: { '0-1': m, '0-2': m, 'orb-1': m, 'tab-1': m } })).rooms, ['tab-1 2027-02-10']);
});
test('runRoomReadyMorning: one room failing does not stop the others', async () => {
  const done = [];
  await runRoomReadyMorning({ now: () => at('09:00'), log: quiet, arrivals: async () => [{ ...ARRIVAL, roomCode: '0-1' }, ARRIVAL], mark: async () => mark('02:00', DAY), room: async () => [], send: async ({ roomCode }) => { if (roomCode === '0-1') throw new Error('x'); done.push(roomCode); } });
  assert.deepEqual(done, ['6-2']);
});
