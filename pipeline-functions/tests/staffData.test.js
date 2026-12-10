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

test('a link sees only its own team: bookings without phone, email or lock codes', async () => {
  const d = seed();
  const r = await run(d, { op: 'query', col: 'reservations', where: [['checkout', '>=', '2026-10-01']] });
  assert.deepEqual(ids(r), ['r1', 'r2']);
  assert.ok(!JSON.stringify(r).match(/555|a@b\.c|999|34 600/), JSON.stringify(r));
  const [a, b] = r.docs.map(x => x.data.phone);
  assert.equal(a, b, 'the same phone stays recognisably the same');
  assert.match(a, /^1\d{11}$/);
});

test('guest forms: own rooms only, no contact or passport', async () => {
  const d = seed();
  const r = await run(d, { op: 'query', col: 'checkin_guests', where: [['arrivalDate', '>=', '2026-10-01'], ['arrivalDate', '<=', '2026-11-01']] });
  assert.deepEqual(ids(r), ['g1', 'g3']);
  assert.ok(!JSON.stringify(r).match(/contact|passport|555/));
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
  assert.deepEqual(links.docs[0].data, { status: 'confirmed' });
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

test('opening the door for today\'s arrival, and nothing else on a guest record', async () => {
  const d = seed();
  const r = await run(d, { op: 'update', col: 'checkin_guests', id: 'g1', data: { manualUnlock: true, unlockedAt: { __serverTimestamp: true }, aptId: 'tab-1' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([d['checkin_guests/g1'].manualUnlock, d['checkin_guests/g1'].aptId, d['checkin_guests/g1'].unlockedAt], [true, '6-1', 'SERVER_TIME']);
  denied(await run(d, { op: 'update', col: 'checkin_guests', id: 'g2', data: { manualUnlock: true } }));
  denied(await run(d, { op: 'update', col: 'checkin_guests', id: 'g3', data: { manualUnlock: true } }));   // arrives next week
  denied(await run(d, { op: 'set', col: 'checkin_guests', id: 'g1', merge: true, data: { name: 'x' } }));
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
