'use strict';
// The cleaner page's only way to the database: an active staff link sees and changes its own team's rooms.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runStaffData } = require('../controllers/staffData');

const T = '1'.repeat(32);
const OFF = '2'.repeat(32);
const NOW = { today: '2026-10-12' };

const seed = () => ({
  ['hk_staff_links/' + T]: { active: true, name: 'Nino', teamIds: ['a'], canReportDamage: true, secretNote: 'x' },
  ['hk_staff_links/' + OFF]: { active: false, name: 'Old', teamIds: ['a'] },
  'checkin_admin/config': { hkSettings: { teams: [{ id: 'a', label: 'A', roomCodes: ['6-1'] }, { id: 'b', label: 'B', roomCodes: ['tab-1'] }] }, categoryCapacity: { x: 2 }, services: [1], docSignatory: 'private' },
  'checkin_rooms/6-1': { displayName: 'Maxela 6-1', site: 'shartava' },
  'checkin_rooms/tab-1': { displayName: 'Freedom 1', site: 'centre' },
  'checkin_apartments/6-1': { normalCapacity: 3, doorCode: '4321#', wifiPass: 'p' },
  'reservations/r1': { roomCode: '6-1', checkin: '2026-10-10', checkout: '2026-10-12', guest: 'Ada Test', phone: '+995 555 111 222', email: 'a@b.c', tuyaPassword: '999' },
  'reservations/r2': { roomCode: '6-1', checkin: '2026-10-12', checkout: '2026-10-15', guest: 'Ada Test', phone: '995555111222' },
  'reservations/r3': { roomCode: 'tab-1', checkin: '2026-10-12', checkout: '2026-10-14', guest: 'Other', phone: '+34 600 000 000' },
  'checkin_guests/g1': { aptId: '6-1', arrivalDate: '2026-10-12', checkoutDate: '2026-10-15', name: 'Ada Test', contact: '+995 555 111 222', passportUrl: 'u', matchedReservationId: 'r2' },
  'checkin_guests/g2': { aptId: 'tab-1', arrivalDate: '2026-10-12', checkoutDate: '2026-10-14', name: 'Other', contact: '+34', matchedReservationId: 'r3' },
  'checkin_guests/g3': { aptId: '6-1', arrivalDate: '2026-10-20', checkoutDate: '2026-10-22', name: 'Later', matchedReservationId: 'r9' },
  'hk_status/6-1_2026-10-12': { roomCode: '6-1', date: '2026-10-12', done: false },
  'hk_status/tab-1_2026-10-12': { roomCode: 'tab-1', date: '2026-10-12', done: false },
  'hk_damage_reports/d2': { roomCode: 'tab-1', reportDate: '2026-10-12', photos: [] },
  'stay_links/r1_r2': { status: 'confirmed', nextCheckin: '2026-10-12', guestName: 'Ada Test' },
});

function fakeCtx(docs) {
  const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
  const ops = { '==': (a, b) => a === b, '>=': (a, b) => a !== undefined && a >= b, '<=': (a, b) => a !== undefined && a <= b };
  return {
    testClock: NOW,
    getDocData: async (c, id) => (docs[c + '/' + id] ? { ...docs[c + '/' + id] } : null),
    queryWhere: async (c, filters) => col(c).filter(d => filters.every(([f, op, v]) => ops[op](d[f], v))),
    listDocs: async c => col(c),
    writeDoc: async (c, id, data, merge) => { docs[c + '/' + id] = merge ? { ...(docs[c + '/' + id] || {}), ...data } : { ...data }; },
    serverTimestamp: () => 'SERVER_TIME',
    arrayUnion: items => ({ union: items }),
    increment: n => ({ inc: n }),
    pseudonym: s => '1' + String([...s].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 1e9, 7)).padStart(11, '0'),
    rateLimit: async () => false,
  };
}
const run = (docs, p, token = T) => runStaffData(fakeCtx(docs), { staffToken: token, ...p }, { ip: '1' });
const denied = r => assert.equal(r.ok, false, JSON.stringify(r));
const ids = r => r.docs.map(d => d.id).sort();

test('without an active link nothing is answered', async () => {
  const d = seed();
  for (const token of ['', 'abc', OFF, '3'.repeat(32)]) {
    denied(await run(d, { op: 'query', col: 'reservations', where: [['checkout', '>=', '2026-10-01']] }, token));
    denied(await run(d, { op: 'set', col: 'hk_status', id: '6-1_2026-10-12', data: { done: true }, merge: true }, token));
  }
  // but the page may learn that a link was turned off
  const off = await run(d, { op: 'get', col: 'hk_staff_links', id: OFF }, OFF);
  assert.deepEqual([off.ok, off.doc.data.active], [true, false]);
});

const q = (d, col, field = col === 'checkin_guests' ? 'arrivalDate' : 'checkout') => run(d, { op: 'query', col, where: [[field, '>=', '2026-10-01']] });
// what a cleaner may be told about a booking or an arrival form: room, dates, times, head count, two yes/no flags
const BOOKING = ['checkin', 'checkinTime', 'checkout', 'checkoutTime', 'continues', 'guestCount', 'roomCode', 'status'];
const FORM = ['aptId', 'arrivalDate', 'checkoutDate', 'companionGuest', 'expectedCheckInTime', 'expectedCheckInWindow', 'guestConfirmedCheckout', 'guests', 'matchedReservationId'];

test('bookings carry room, dates and the back-to-back flag: no names, numbers, phones or real ids', async () => {
  const r = await q(seed(), 'reservations');
  assert.equal(r.docs.length, 2);
  for (const d of r.docs) assert.deepEqual(Object.keys(d.data).filter(k => !BOOKING.includes(k)), []);
  assert.ok(!JSON.stringify(r).match(/Ada|Test|555|a@b\.c|999|34 600|"r1"|"r2"/), JSON.stringify(r));
  assert.deepEqual(r.docs.map(d => [d.data.checkout, d.data.continues]).sort(), [['2026-10-12', true], ['2026-10-15', false]]);
});

test('arrival forms never carry the guest\'s page key or name, and still point at their booking', async () => {
  const d = seed();
  const forms = await q(d, 'checkin_guests');
  assert.equal(forms.docs.length, 2);
  for (const f of forms.docs) assert.deepEqual(Object.keys(f.data).filter(k => !FORM.includes(k)), []);
  assert.ok(!JSON.stringify(forms).match(/Ada|Later|Test|555|"g1"|"g3"/), JSON.stringify(forms));
  const second = (await q(d, 'reservations')).docs.find(x => x.data.checkout === '2026-10-15');
  assert.equal(forms.docs.find(x => x.data.arrivalDate === '2026-10-12').data.matchedReservationId, second.id);
});

test('cleaning records and damage reports: no guest details and no other link\'s key', async () => {
  const d = seed();
  d['hk_status/6-1_2026-10-12'].doneByLinkId = OFF;
  d['hk_damage_reports/d9'] = { roomCode: '6-1', reportDate: '2026-10-12', description: 'cup', photos: [{ url: 'u', name: 'n', by: 'x' }],
    reportedBy: { name: 'Old', linkId: OFF }, guest: { guestName: 'Ada Test', reservationNumber: '77', guestFormId: 'b'.repeat(32) } };
  const out = JSON.stringify([await q(d, 'hk_status', 'date'), await q(d, 'hk_damage_reports', 'reportDate')]);
  assert.ok(!out.includes(OFF) && !out.match(/Ada|b{32}|guestName|reservationNumber|reportedBy/), out);
  assert.ok(out.includes('cup'));
});

test('a damage report gets the departing guest from the server, whatever the page sends', async () => {
  const d = seed();
  await run(d, { op: 'set', col: 'hk_damage_reports', id: 'd1', data: { reportId: 'd1', roomCode: '6-1', reportDate: '2026-10-12', guest: { guestName: 'Forged' } } });
  const guest = d['hk_damage_reports/d1'].guest;
  assert.deepEqual([guest.guestName, guest.reservationDocId, guest.checkout], ['Ada Test', 'r1', '2026-10-12']);
});

test('settings, rooms and apartments: only what the board needs', async () => {
  const d = seed();
  const cfg = await run(d, { op: 'get', col: 'checkin_admin', id: 'config' });
  assert.deepEqual(Object.keys(cfg.doc.data).sort(), ['categoryCapacity', 'hkSettings']);
  assert.equal((await run(d, { op: 'query', col: 'checkin_rooms', where: [] })).docs.length, 2);
  const apt = await run(d, { op: 'get', col: 'checkin_apartments', id: '6-1' });
  assert.deepEqual(apt.doc.data, { normalCapacity: 3 });
  assert.equal((await run(d, { op: 'get', col: 'checkin_apartments', id: 'tab-1' })).doc, null);
  assert.deepEqual(ids(await run(d, { op: 'query', col: 'hk_status', where: [['date', '>=', '2026-10-01']] })), ['6-1_2026-10-12']);
  assert.deepEqual(ids(await run(d, { op: 'query', col: 'hk_damage_reports', where: [['reportDate', '>=', '2026-10-01']] })), []);
  const links = await run(d, { op: 'query', col: 'stay_links', where: [['nextCheckin', '>=', '2026-10-01']] });
  assert.deepEqual(links.docs, []);   // the back-to-back flag now comes with the booking
  for (const col of ['hk_staff_links', 'search_failures', 'service_requests', 'checkin_type_codes']) denied(await run(d, { op: 'query', col, where: [] }));
  denied(await run(d, { op: 'get', col: 'reservations', id: 'r1' }));
});

test('marking done: own rooms, signed with the link\'s own name', async () => {
  const d = seed();
  const r = await run(d, { op: 'set', col: 'hk_status', id: '6-1_2026-10-12', merge: true, data: { done: true, roomCode: '6-1', date: '2026-10-12', doneBy: 'Someone else', doneByLinkId: 'x', doneAt: { __serverTimestamp: true }, updatedAt: { __serverTimestamp: true }, arrivalMirror: false, extra: 'no' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const s = d['hk_status/6-1_2026-10-12'];
  assert.deepEqual([s.done, s.doneBy, s.doneByLinkId, s.doneAt, s.extra], [true, 'Nino', T, 'SERVER_TIME', undefined]);
  denied(await run(d, { op: 'set', col: 'hk_status', id: 'tab-1_2026-10-12', merge: true, data: { done: true, roomCode: 'tab-1' } }));
});

test('opening the door for today\'s arrival, by the stand-in id only, and nothing else on a guest record', async () => {
  const d = seed();
  const forms = (await q(d, 'checkin_guests')).docs;
  const today = forms.find(f => f.data.arrivalDate === '2026-10-12').id;
  const later = forms.find(f => f.data.arrivalDate === '2026-10-20').id;
  const open = id => run(d, { op: 'update', col: 'checkin_guests', id, data: { manualUnlock: true, aptId: 'tab-1' } });
  assert.equal((await open(today)).ok, true);
  assert.deepEqual([d['checkin_guests/g1'].manualUnlock, d['checkin_guests/g1'].aptId, d['checkin_guests/g1'].unlockedAt], [true, '6-1', 'SERVER_TIME']);
  denied(await open(later));          // arrives next week
  denied(await open('g1'));           // a real record id is no longer accepted
  denied(await open('g2'));           // another team's room
  denied(await run(d, { op: 'set', col: 'checkin_guests', id: today, merge: true, data: { name: 'x' } }));
});

test('damage reports and ready photos: own rooms; the reporter is the link', async () => {
  const d = seed();
  const rec = { url: 'https://x/p.jpg', name: 'p.jpg' };
  const made = await run(d, { op: 'set', col: 'hk_damage_reports', id: 'd1', data: { reportId: 'd1', roomCode: '6-1', reportDate: '2026-10-12', reportedBy: { name: 'Boss', linkId: 'x' }, status: 'closed', photos: [rec], photoCount: 1, createdAt: { __serverTimestamp: true } } });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual([d['hk_damage_reports/d1'].reportedBy, d['hk_damage_reports/d1'].status], [{ name: 'Nino', linkId: T }, 'open']);
  denied(await run(d, { op: 'set', col: 'hk_damage_reports', id: 'd3', data: { roomCode: 'tab-1' } }));
  denied(await run(d, { op: 'set', col: 'hk_damage_reports', id: 'd2', data: { roomCode: '6-1' } }));   // someone else's report is not overwritten
  const add = await run(d, { op: 'update', col: 'hk_damage_reports', id: 'd1', data: { photos: { __arrayUnion: [rec] }, photoCount: { __increment: 1 }, status: 'closed' } });
  assert.equal(add.ok, true);
  assert.deepEqual([d['hk_damage_reports/d1'].photos, d['hk_damage_reports/d1'].photoCount, d['hk_damage_reports/d1'].status], [{ union: [rec] }, { inc: 1 }, 'open']);
  const ready = await run(d, { op: 'update', col: 'hk_status', id: '6-1_2026-10-12', data: { readyPhotos: { __arrayUnion: [rec] }, done: true } });
  assert.equal(ready.ok, true);
  assert.deepEqual([d['hk_status/6-1_2026-10-12'].readyPhotos, d['hk_status/6-1_2026-10-12'].done], [{ union: [rec] }, false]);
});

test('a photo address must be https: nothing else is stored', async () => {
  const d = seed();
  const good = { url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a', name: 'a.jpg' };
  const bad = [{ url: 'javascript:alert(1)', name: 'x' }, { url: 'data:text/html,x' }, { url: 'http://evil.test/a' }, 'javascript:alert(1)', null];
  await run(d, { op: 'set', col: 'hk_damage_reports', id: 'd7', data: { reportId: 'd7', roomCode: '6-1', reportDate: '2026-10-12', photos: [good, ...bad] } });
  assert.deepEqual(d['hk_damage_reports/d7'].photos, [good]);
  await run(d, { op: 'update', col: 'hk_damage_reports', id: 'd7', data: { photos: { __arrayUnion: [bad[0], good] } } });
  assert.deepEqual(d['hk_damage_reports/d7'].photos, { union: [good] });
  await run(d, { op: 'update', col: 'hk_status', id: '6-1_2026-10-12', data: { readyPhotos: { __arrayUnion: [bad[0], good] } } });
  assert.deepEqual(d['hk_status/6-1_2026-10-12'].readyPhotos, { union: [good] });
});

test('the next-arrival marker keeps the day it was cleaned (the stale-marker check needs it)', async () => {
  const d = seed();
  const r = await run(d, { op: 'set', col: 'hk_status', id: '6-1_2026-10-15', merge: true, data: { done: true, roomCode: '6-1', date: '2026-10-15', arrivalMirror: true, mirroredFrom: '2026-10-12' } });
  assert.equal(r.ok, true);
  const s = d['hk_status/6-1_2026-10-15'];
  assert.deepEqual([s.arrivalMirror, s.mirroredFrom], [true, '2026-10-12']);
});

test('the cleaner page never gets "same guest continues" for two calendar bookings unless it was linked by hand', async () => {
  const d = seed();
  for (const id of ['reservations/r1', 'reservations/r2']) delete d[id];
  delete d['stay_links/r1_r2'];
  const cal = (checkin, checkout) => ({ roomCode: '6-1', checkin, checkout, guest: 'Reserved', syncSource: 'airbnb_ical' });
  d['reservations/ical_one'] = cal('2026-10-10', '2026-10-12');
  d['reservations/ical_two'] = cal('2026-10-12', '2026-10-15');
  const flags = async () => (await q(d, 'reservations')).docs.map(x => x.data.continues);
  assert.deepEqual(await flags(), [false, false]);
  d['stay_links/ical_one__ical_two'] = { status: 'confirmed' };
  assert.deepEqual((await flags()).sort(), [false, true]);
});

// ---------------------------------------------------------------- cash to collect after an automatic extension
const cashRecord = extra => ({ roomCode: '6-1', checkout: '2026-10-12', amount: 120, currency: 'GEL', status: 'open', guestFirstName: 'Ada', reservationNumber: '00999', extensionId: 'ext_00999', history: [], ...extra });
/** The same database, plus the cash records' own adapter (pipeline-functions/controllers/cashRecords.js). */
function cashCtx(docs, records) {
  return { ...fakeCtx(docs), cash: {
    now: () => 111,
    listOpen: async () => Object.entries(records).filter(([, r]) => ['open', 'found', 'not_found'].includes(r.status)).map(([id, r]) => ({ id, ...r })),
    change: async (id, make) => { const patch = make(records[id] ? { ...records[id] } : null); if (patch) Object.assign(records[id], patch); return !!patch; },
  } };
}
const cashRun = (records, p, token = T) => runStaffData(cashCtx(seed(), records), { staffToken: token, ...p }, { ip: '1' });
const cashList = records => cashRun(records, { op: 'query', col: 'cash_records', where: [['checkout', '>=', '2026-10-01']] });

test('cash: a cleaner gets the amount for their own rooms only, without the guest or booking', async () => {
  const records = { ext_00999: cashRecord(), other: cashRecord({ roomCode: 'tab-1' }), done: cashRecord({ status: 'collected' }) };
  const r = await cashList(records);
  assert.equal(r.docs.length, 1);
  assert.deepEqual(r.docs[0].data, { roomCode: '6-1', checkout: '2026-10-12', amount: 120, currency: 'GEL', status: 'open' });
  assert.ok(!JSON.stringify(r).match(/Ada|00999/), JSON.stringify(r));
});

test('cash: Found / Not found changes only the status, under the cleaner\'s name; a wrong tap can be corrected', async () => {
  const records = { ext_00999: cashRecord() };
  const id = (await cashList(records)).docs[0].id;
  const tap = status => cashRun(records, { op: 'update', col: 'cash_records', id, data: { status, amount: 1 } });
  assert.equal((await tap('found')).ok, true);
  assert.deepEqual([records.ext_00999.status, records.ext_00999.statusBy, records.ext_00999.statusAtMs, records.ext_00999.amount], ['found', 'Nino', 111, 120]);
  assert.equal((await tap('found')).ok, true, 'tapping the same again is not an error');
  assert.equal(records.ext_00999.history.length, 1);
  assert.equal((await tap('not_found')).ok, true);
  assert.equal(records.ext_00999.status, 'not_found');
});

test('cash: nothing else can be done with it', async () => {
  const records = { mine: cashRecord(), theirs: cashRecord({ roomCode: 'tab-1' }), later: cashRecord({ checkout: '2026-10-14' }) };
  const id = k => 'c_' + require('node:crypto').createHmac('sha256', 'staff').update('c|' + k).digest('hex').slice(0, 24);
  const upd = (k, data, token) => cashRun(records, { op: 'update', col: 'cash_records', id: k, data }, token);
  denied(await upd(id('mine'), { status: 'collected' }));
  denied(await upd(id('theirs'), { status: 'found' }));
  denied(await upd(id('later'), { status: 'found' }));       // the guest has not checked out yet
  denied(await upd('mine', { status: 'found' }));            // real ids are not accepted
  denied(await upd(id('mine'), { status: 'found' }, OFF));
  denied(await cashRun(records, { op: 'set', col: 'cash_records', id: id('mine'), data: { status: 'found' }, merge: true }));
  assert.deepEqual(Object.values(records).map(r => r.status), ['open', 'open', 'open']);
});
