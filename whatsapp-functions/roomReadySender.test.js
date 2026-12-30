'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sendRoomReady, runRoomReadyCheck, unitMarkedReady, arrivingGuest } = require('./roomReadySender');

const DAY = '2027-02-10';
const at = (hm, day = DAY) => Date.parse(`${day}T${hm}:00+04:00`);
const quiet = { log() {}, error() {} };
const FORM = { name: 'Test Guest', contact: '+995 500 00 00 00', matchedReservationId: '009000001_001' };
const ARRIVAL = { reservationNumber: '009000001', roomCode: '6-2', checkin: DAY, checkout: '2027-02-13', status: 'OK2', guest: 'Test Guest', syncedAt: { toMillis: () => at('11:30') } };
const LEAVING = { ...ARRIVAL, reservationNumber: '009000002', checkin: '2027-02-07', checkout: DAY, guest: 'Other Guest' };

function world(over = {}) {
  const w = { sent: [], records: [], claims: new Set(), form: FORM, arrivals: [ARRIVAL], pushes: [], nowMs: at('12:00'), meta: { messages: [{ id: 'wamid.test' }] }, ...over };
  w.deps = {
    log: quiet,
    now: () => w.nowMs,
    forms: async () => (w.forms || [w.form]).filter(Boolean),
    arrivals: async () => w.arrivals,
    push: async (p) => { w.pushes.push(p.body); },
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
test('sendRoomReady: the click and the 2-minute check at the same moment send once', async () => {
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

const check = async (nowMs, { arrivals = [ARRIVAL], marks = { '6-2': mark('15:00', '2027-02-08', { arrivalMirror: true }) }, form = () => FORM, handled = () => false } = {}) => {
  const rooms = []; const reads = [];
  await runRoomReadyCheck({
    now: () => nowMs, log: quiet,
    arrivals: async () => { reads.push('arrivals'); return arrivals; },
    mark: async (r) => marks[r] || null,
    handled: async (k) => handled(k),
    forms: async (r) => { reads.push('form'); return [form(r)].filter(Boolean); },
    room: async (r) => { reads.push('room'); return arrivals.filter((x) => x.roomCode === r); },
    send: async (x) => { rooms.push(`${x.roomCode} ${x.date}`); },
  });
  return { rooms, reads };
};
test('runRoomReadyCheck: a unit marked earlier is sent from 11:00, never before, never from 15:00', async () => {
  for (const hm of ['11:00', '11:01', '14:59']) assert.deepEqual((await check(at(hm))).rooms, ['6-2 2027-02-10'], hm);
  for (const hm of ['00:00', '01:21', '09:00', '10:59', '15:00', '23:48']) assert.deepEqual(await check(at(hm)), { rooms: [], reads: [] }, hm);
});
test('runRoomReadyCheck: already marked ready, the form comes later: sent then, but not from 15:00', async () => {
  const formAt = (hm) => (nowMs) => check(nowMs, { form: () => (nowMs >= at(hm) ? FORM : null) });
  assert.deepEqual((await formAt('12:30')(at('12:28'))).rooms, []);
  assert.deepEqual((await formAt('12:30')(at('12:30'))).rooms, ['6-2 2027-02-10']);
  assert.deepEqual((await formAt('15:10')(at('14:58'))).rooms, []);
  assert.deepEqual((await formAt('15:10')(at('15:12'))).rooms, []);
});
test('runRoomReadyCheck: a room already handled today is not looked at again', async () => {
  assert.deepEqual(await check(at('11:02'), { handled: () => true }), { rooms: [], reads: ['arrivals'] });
});
test('runRoomReadyCheck: not for cancelled bookings, blocks, excluded rooms or rooms not marked', async () => {
  const m = mark('02:00', DAY);
  const arrivals = [{ ...ARRIVAL, roomCode: '0-1', status: 'CANCELLED' }, { ...ARRIVAL, roomCode: '0-2', guest: 'fake fake' }, { ...ARRIVAL, roomCode: 'orb-1' }, { ...ARRIVAL, roomCode: '0-3' }, { ...ARRIVAL, roomCode: 'tab-1' }];
  assert.deepEqual((await check(at('11:00'), { arrivals, marks: { '0-1': m, '0-2': m, 'orb-1': m, 'tab-1': m } })).rooms, ['tab-1 2027-02-10']);
});
test('runRoomReadyCheck: one room failing does not stop the others', async () => {
  const r = await check(at('11:00'), { arrivals: [{ ...ARRIVAL, roomCode: '0-1' }, ARRIVAL], marks: { '0-1': mark('02:00', DAY), '6-2': mark('02:00', DAY) }, form: (x) => { if (x === '0-1') throw new Error('x'); return FORM; } });
  assert.deepEqual(r.rooms, ['6-2 2027-02-10']);
});
test('sendRoomReady: a second room of a booking already told is settled once', async () => {
  const w = world({ arrivals: [{ ...ARRIVAL, roomCode: '6-3' }] }); w.records.push({ status: 'sent', reservationNumber: '009000001' });
  await sendRoomReady({ roomCode: '6-3', date: DAY }, w.deps);
  assert.equal(w.sent.length, 0); assert.ok(w.claims.has(`room_ready_6-3_${DAY}`));
});

// 30 Dec 2026: a cancelled guest's old WhatsApp form was the only one for the unit and day (the guest who really
// arrives had chosen Telegram), so the cancelled guest was told that the unit is ready.
const OLD = { ...ARRIVAL, reservationNumber: '009000005', status: 'CANCELLED', guest: 'Cancelled Guest' };
const OLD_FORM = { ...FORM, name: 'Cancelled Guest', contact: '995500000005', matchedReservationId: '009000005_001' };
test('a cancelled booking never gets the message, also when another guest arrives in that unit', async () => {
  for (const status of ['CANCELLED', 'Cancelled', 'CL']) {
    const w = world({ form: OLD_FORM, arrivals: [{ ...OLD, status }, ARRIVAL] });
    await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
    assert.deepEqual([w.sent.length, w.records.length, w.claims.size, w.pushes.length], [0, 0, 0, 0], status);
  }
});
test('the live guest gets it when a cancelled guest has a form for the same unit and day', async () => {
  const w = world({ forms: [OLD_FORM, FORM], arrivals: [OLD, ARRIVAL] });
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  assert.deepEqual(w.sent.map((m) => m.to), ['995500000000']);
});
test('arrivingGuest: only a form of a live booking of this unit that arrives this day', () => {
  const pick = (form, arrival) => arrivingGuest({ forms: [form], arrivals: [arrival], roomCode: '6-2', date: DAY });
  assert.equal(pick(FORM, ARRIVAL).booking, ARRIVAL);
  assert.equal(pick(FORM, { ...ARRIVAL, reservationNumber: '009000001_002' }).form, FORM, 'a booking with several rooms');
  assert.equal(pick({ ...FORM, matchedReservationId: '' }, ARRIVAL), null, 'a form of no known booking');
  assert.equal(pick(FORM, { ...ARRIVAL, roomCode: '6-3' }), null, 'moved to another unit');
  assert.equal(pick(FORM, { ...ARRIVAL, checkin: '2027-02-11' }), null, 'arrives another day');
  assert.equal(pick(FORM, { ...ARRIVAL, guest: 'fake fake' }), null);
});
test('booking data older than 6 hours: no message, one push to the owner; sent once the data is fresh', async () => {
  const w = world({ arrivals: [{ ...ARRIVAL, syncedAt: { toMillis: () => at('04:15') } }] });
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  assert.equal(w.sent.length + w.records.length, 0);
  assert.deepEqual(w.pushes, ['6-2 is ready, booking data is 7 hours old, check MiniHotel']);
  w.arrivals = [{ ...ARRIVAL, syncedAt: { toMillis: () => at('11:58') } }];
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  assert.equal(w.sent.length, 1);
});
test('exactly 6 hours is still fresh; no sync time at all counts as old', async () => {
  const fresh = world({ arrivals: [{ ...ARRIVAL, syncedAt: { toMillis: () => at('06:00') } }] });
  await sendRoomReady({ roomCode: '6-2', date: DAY }, fresh.deps);
  assert.deepEqual([fresh.sent.length, fresh.pushes.length], [1, 0]);
  const unknown = world({ arrivals: [{ ...ARRIVAL, syncedAt: undefined }] });
  await sendRoomReady({ roomCode: '6-2', date: DAY }, unknown.deps);
  assert.equal(unknown.sent.length, 0);
  assert.deepEqual(unknown.pushes, ['6-2 is ready, booking data has no sync time, check MiniHotel']);
});
test('old data, but the guest was told already: no push', async () => {
  const w = world({ arrivals: [{ ...ARRIVAL, syncedAt: { toMillis: () => at('01:00') } }] });
  w.records.push({ status: 'sent', reservationNumber: '009000001' });
  await sendRoomReady({ roomCode: '6-2', date: DAY }, w.deps);
  assert.equal(w.pushes.length + w.sent.length, 0);
});
test('runRoomReadyCheck: only a cancelled guest has a form: nothing; old data: handed on once', async () => {
  assert.deepEqual((await check(at('12:00'), { arrivals: [OLD, ARRIVAL], form: () => OLD_FORM })).rooms, []);
  const old = [{ ...ARRIVAL, syncedAt: { toMillis: () => at('01:00') } }];
  assert.deepEqual((await check(at('12:00'), { arrivals: old })).rooms, ['6-2 2027-02-10']);
  const again = await check(at('12:02'), { arrivals: old, handled: (k) => k.includes('stale') });
  assert.deepEqual(again, { rooms: [], reads: ['arrivals', 'form'] });
});
