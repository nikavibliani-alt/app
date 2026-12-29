'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isRoomReadyDateToday, tbilisiToday, isRoomReadyExcluded, isRoomReadyHour, ROOM_READY_FROM_HOUR } = require('./roomReadyDate');

const NOW = Date.parse('2026-10-04T07:51:32Z'); // 11:51 Tbilisi

test('today in Tbilisi time passes', () => {
  assert.equal(tbilisiToday(NOW), '2026-10-04');
  assert.equal(isRoomReadyDateToday('2026-10-04', NOW), true);
});
test('future date is skipped (the 10 Oct guest case)', () => {
  assert.equal(isRoomReadyDateToday('2026-10-10', NOW), false);
});
test('past date is skipped', () => {
  assert.equal(isRoomReadyDateToday('2026-10-03', NOW), false);
});
test('uses Tbilisi day, not UTC (23:30 UTC is already tomorrow)', () => {
  const lateUtc = Date.parse('2026-10-04T21:30:00Z');
  assert.equal(isRoomReadyDateToday('2026-10-05', lateUtc), true);
  assert.equal(isRoomReadyDateToday('2026-10-04', lateUtc), false);
});
test('missing date is skipped', () => {
  assert.equal(isRoomReadyDateToday('', NOW), false);
  assert.equal(isRoomReadyDateToday(undefined, NOW), false);
});
test('no room-ready message for Orbeliani, VGL and XCV rooms', () => {
  for (const code of ['orb-1', 'orb-2', 'orb-3', 'vgl-st1', 'vgl-st2', 'vgl-ap3', 'vgl-ap4', 'xcv-1', 'xcv-2', 'XCV-1', ' vgl-ap4 ']) {
    assert.equal(isRoomReadyExcluded(code), true, code);
  }
});
test('Shartava and Freedom Square rooms keep their room-ready message', () => {
  for (const code of ['0-1', '0-5', '6-2', '6-3', '7-4', 'tab-1', 'tab-2', 'tab-3']) {
    assert.equal(isRoomReadyExcluded(code), false, code);
  }
  assert.equal(isRoomReadyExcluded(''), false);
  assert.equal(isRoomReadyExcluded(undefined), false);
});

// Owner, 30 Dec 2026: a guest gets it only from 11:00 to 15:00 (Tbilisi) on the arrival day, never at night.
test('from 11:00 to 14:59 Tbilisi the message may go out', () => {
  for (const t of ['11:00:00', '12:30:00', '14:59:59']) assert.equal(isRoomReadyHour(Date.parse(`2027-02-10T${t}+04:00`)), true, t);
});
test('at night, early in the morning and from 15:00 it never goes out', () => {
  for (const t of ['00:00:00', '01:21:00', '09:00:00', '10:59:59', '15:00:00', '18:07:00', '23:48:00']) assert.equal(isRoomReadyHour(Date.parse(`2027-02-10T${t}+04:00`)), false, t);
});
test('roomReadyNotification: a Done at 23:48, 01:21 or 10:59 on the arrival day stops before any read or send', async () => {
  const { roomReadyNotification } = require('./index');
  const realNow = Date.now; const realFetch = global.fetch; const realLog = console.log;
  for (const t of ['23:48', '01:21', '10:59']) {
    const logs = []; let sent = 0;
    Date.now = () => Date.parse(`2027-02-10T${t}:00+04:00`);
    global.fetch = async () => { sent += 1; return { json: async () => ({}) }; };
    console.log = (...a) => logs.push(a.join(' '));
    try {
      await roomReadyNotification.run({ data: { before: { exists: false }, after: { exists: true, data: () => ({ done: true, roomCode: '0-9', date: '2027-02-10' }) } } });
    } finally { Date.now = realNow; global.fetch = realFetch; console.log = realLog; }
    assert.equal(sent, 0);
    assert.match(logs.join('\n'), /skipped: outside 11:00-15:00 \(0-9 \/ 2027-02-10\)/, t);
  }
});
test('the first message hour is the hour the door code shows for a cleaned unit', () => {
  const { checkinPageState } = require('./liveData');
  const open = (hour) => checkinPageState({ form: { arrivalDate: '2027-02-10' }, reservation: { checkin: '2027-02-10', checkout: '2027-02-12', status: 'OK' }, checkInTime: '15:00', hkDoneToday: true, nowMs: Date.parse(`2027-02-10T${hour}:00:00+04:00`) }).unlocked;
  assert.equal(open(ROOM_READY_FROM_HOUR), true);
  assert.equal(open(ROOM_READY_FROM_HOUR - 1), false);
});
