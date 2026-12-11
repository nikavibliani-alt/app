'use strict';
// The guest page's only way to the database: each guest sees and changes their own things, nothing else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGuestData } = require('../controllers/guestData');
const { runGuestStay, runGuestFind } = require('../controllers/guestApi');
const { roomGroup } = require('../lib/room-group');

const A = 'a'.repeat(32);      // the guest under test, room 6-1
const C = 'c'.repeat(32);      // their companion
const E = 'e'.repeat(32);      // an unrelated guest, tab-1
const NEW = 'f'.repeat(32);

const seed = () => ({
  'reservations/100000001_001': { reservationNumber: '100000001_001', roomCode: '6-1', checkin: '2026-10-12', checkout: '2026-10-15', status: 'OK', guest: 'Ada Test', phone: '+995 555 111 222' },
  'reservations/100000002_001': { reservationNumber: '100000002_001', roomCode: 'tab-1', checkin: '2026-10-12', checkout: '2026-10-14', status: 'OK', guest: 'Other Person', phone: '+34 600 000 000' },
  ['checkin_guests/' + A]: { isPrimaryGuest: true, matchedReservationId: '100000001_001', aptId: '6-1', name: 'Ada Test', contact: '+995 555 111 222', contactType: 'wa', passportUrl: 'https://firebasestorage.googleapis.com/v0/b/sleepy-5c962.firebasestorage.app/o/passport_uploads%2Fx%2Fy?alt=media&token=t', agreementSignature: 'Ada Test', agreementText: 'long text', arrivalDate: '2026-10-12', checkoutDate: '2026-10-15' },
  ['checkin_guests/' + C]: { companionGuest: true, matchedReservationId: '100000001_001', aptId: '6-1', name: 'Bo Test', contact: '+995 555 333 444', passportUrl: 'u', primaryGuestId: A },
  ['checkin_guests/' + E]: { isPrimaryGuest: true, matchedReservationId: '100000002_001', aptId: 'tab-1', name: 'Other Person', contact: '+34 600 000 000', passportUrl: 'u' },
  'checkin_requests/mine': { guestId: A, status: 'PENDING', serviceName: 'Cleaning' },
  'checkin_requests/theirs': { guestId: E, status: 'PENDING', serviceName: 'Laundry' },
  'service_requests/srTheirs': { guestId: E, status: 'PENDING' },
  'checkin_admin/config': { visibility: { x: 1 }, services: [{ id: 'cleaning' }], docSignatory: 'private', whatsappMessages: { a: 'b' }, hkSettings: { a: 1 }, aptTypes: {} },
  'checkin_rooms/6-1': { displayName: 'Maxela 6-1', site: 'maxela' },
  'checkin_apartments/6-1': { checkInTime: '15:00', doorCode: '4321#' },
  'checkin_apartments/tab-1': { checkInTime: '14:00', doorCode: '5555#' },
  'checkin_type_codes/MAXELA': { entranceCode: '7788' },
  'checkin_type_codes/FREEDOM': { entranceCode: '9900' },
  'hk_status/6-1_2026-10-12': { done: true, cleaner: 'Someone', note: 'private' },
  'hk_status/tab-1_2026-10-12': { done: true },
});

function fakeCtx(docs, clock = { today: '2026-10-12', hour: 10, minute: 0 }) {
  const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/') && !k.slice(c.length + 1).includes('/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
  let n = 0;
  return {
    testClock: clock,
    getDocData: async (c, id) => (docs[c + '/' + id] ? { ...docs[c + '/' + id] } : null),
    queryDocs: async (c, field, value, max) => col(c).filter(d => d[field] === value).slice(0, max),
    writeDoc: async (c, id, data, merge) => { docs[c + '/' + id] = merge ? { ...(docs[c + '/' + id] || {}), ...data } : { ...data }; },
    addDocData: async (c, data) => { const id = 'new' + (++n); docs[c + '/' + id] = { ...data }; return id; },
    serverTimestamp: () => 'SERVER_TIME',
    rateLimit: async () => false,
    guard: async (keys, change) => change(keys.map(() => [])).value,   // the wrong-try limits are tested in guestApi.test.js
    getReservation: async id => (docs['reservations/' + id] ? { id, ...docs['reservations/' + id] } : null),
    listReservationsByCheckin: async d => col('reservations').filter(r => r.checkin === d),
    listReservationsByBookingIds: async () => [],
    listReservationsByNumberPrefix: async b => col('reservations').filter(r => r.reservationNumber >= b && r.reservationNumber <= b + ''),
    listReservationsByRoom: async room => col('reservations').filter(r => r.roomCode === room),
    listStayLinks: async () => [],
    listGuestsByMatchedReservation: async id => col('checkin_guests').filter(g => g.matchedReservationId === id),
    listGuestsByCompanionToken: async t => col('checkin_guests').filter(g => g.companionToken === t),
    getGuest: async id => (docs['checkin_guests/' + id] ? { id, ...docs['checkin_guests/' + id] } : null),
    getApartment: async id => docs['checkin_apartments/' + id] || null,
    getHkStatus: async (room, d) => docs['hk_status/' + room + '_' + d] || null,
    readElevator: async () => ({ fs: null, rtdb: null }),
    addSearchFailure: async () => {},
    signProof: () => 'proof', verifyProof: () => null,
  };
}
const run = (docs, p, clock) => runGuestData(fakeCtx(docs, clock), p, { ip: '1.1.1.1' });
const asA = (docs, p, clock) => run(docs, { guestToken: A, ...p }, clock);
const denied = r => assert.equal(r.ok, false, JSON.stringify(r));

test('without a guest token only the public settings and room names can be read', async () => {
  const d = seed();
  const cfg = await run(d, { op: 'get', col: 'checkin_admin', id: 'config' });
  assert.deepEqual(Object.keys(cfg.doc.data).sort(), ['aptTypes', 'services', 'visibility']);
  assert.equal((await run(d, { op: 'get', col: 'checkin_rooms', id: '6-1' })).doc.data.displayName, 'Maxela 6-1');
  for (const [col, id] of [['checkin_guests', A], ['checkin_apartments', '6-1'], ['reservations', '100000001_001'], ['checkin_type_codes', 'MAXELA'], ['hk_status', '6-1_2026-10-12'], ['stay_links', 'x'], ['search_failures', 'x'], ['checkin_admin', 'other']]) {
    const r = await run(d, { op: 'get', col, id });
    assert.ok(r.ok === false || r.doc === null, col + ' ' + JSON.stringify(r));
  }
  for (const col of ['checkin_requests', 'checkin_guests', 'reservations', 'service_requests']) denied(await run(d, { op: 'query', col, where: [['guestId', '==', A]] }));
  denied(await run(d, { op: 'set', col: 'checkin_guests', id: A, data: { name: 'x' }, merge: true }));
  denied(await run(d, { op: 'add', col: 'service_requests', data: { guestId: A } }));
  denied(await run(d, { op: 'delete', col: 'checkin_guests', id: A }));
});

test('a record that no longer exists reads as absent (not as an error), and only under its own token', async () => {
  const d = seed();
  const gone = 'b'.repeat(32);
  const r = await run(d, { guestToken: gone, op: 'get', col: 'checkin_guests', id: gone });
  assert.deepEqual([r.ok, r.doc], [true, null]);
  denied(await run(d, { guestToken: gone, op: 'get', col: 'checkin_guests', id: A }));
});

test('a guest reads their own record, with the phone masked and no passport link', async () => {
  const r = await asA(seed(), { op: 'get', col: 'checkin_guests', id: A });
  const g = r.doc.data;
  assert.equal(g.name, 'Ada Test');
  assert.equal(g.passportUrl, 'on-file');
  assert.match(g.contact, /^•+1222$/);
  assert.ok(!('agreementText' in g) && !('agreementSignature' in g));
});

test('another guest cannot be read; people in the same booking show only how they are linked', async () => {
  const d = seed();
  const other = await asA(d, { op: 'get', col: 'checkin_guests', id: E });
  assert.ok(other.ok === false || other.doc === null);
  const mate = await asA(d, { op: 'get', col: 'checkin_guests', id: C });
  assert.deepEqual(Object.keys(mate.doc.data).sort(), ['aptId', 'companionGuest', 'matchedReservationId', 'primaryGuestId']);
  const q = await asA(d, { op: 'query', col: 'checkin_guests', where: [['matchedReservationId', '==', '100000001_001']], limit: 10 });
  assert.equal(q.docs.length, 2);
  assert.ok(!JSON.stringify(q.docs.filter(x => x.id !== A)).match(/555|Bo Test|passport/));
  denied(await asA(d, { op: 'query', col: 'checkin_guests', where: [['matchedReservationId', '==', '100000002_001']] }));
  denied(await asA(d, { op: 'query', col: 'checkin_guests', where: [['name', '==', 'Other Person']] }));
  denied(await asA(d, { op: 'query', col: 'checkin_guests', where: [] }));
});

test('a guest cannot give themselves access, another booking or another room', async () => {
  const d = seed();
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: {
    manualUnlock: true, accessDisabledByAdmin: false, blocked: false, matchedReservationId: '100000002_001', aptId: 'tab-1',
    arrivalDate: '2020-01-01', checkoutDate: '2030-01-01', primaryGuestId: E, isPrimaryGuest: false, relatedReservationIds: ['100000002_001'],
    contact: '+1', name: 'Changed', guestConfirmedCheckin: true, guestConfirmedCheckinAt: { __serverTimestamp: true },
  } });
  const g = d['checkin_guests/' + A];
  assert.equal(g.manualUnlock, undefined);
  assert.equal(g.matchedReservationId, '100000001_001');
  assert.equal(g.aptId, '6-1');
  assert.equal(g.arrivalDate, '2026-10-12');
  assert.equal(g.checkoutDate, '2026-10-15');
  assert.equal(g.primaryGuestId, undefined);
  assert.equal(g.isPrimaryGuest, true);
  assert.deepEqual(g.relatedReservationIds || [], []);
  assert.equal(g.contact, '+995 555 111 222');
  assert.equal(g.guestConfirmedCheckin, true);
  assert.equal(g.guestConfirmedCheckinAt, 'SERVER_TIME');
});

test('a back-to-back extension: the record may take the whole stay\'s check-out date, not any other', async () => {
  const d = seed();
  d['reservations/100000003_001'] = { reservationNumber: '100000003_001', roomCode: '6-1', checkin: '2026-10-15', checkout: '2026-10-18', status: 'OK', guest: 'Ada Test', phone: '+995 555 111 222' };
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { checkoutDate: '2026-10-18' } });
  assert.equal(d['checkin_guests/' + A].checkoutDate, '2026-10-18');
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { checkoutDate: '2026-10-30' } });
  assert.equal(d['checkin_guests/' + A].checkoutDate, '2026-10-18');
});

test('only a real passport upload replaces the passport; a family link is set once', async () => {
  const d = seed();
  const before = d['checkin_guests/' + A].passportUrl;
  for (const bad of ['on-file', 'javascript:alert(1)', 'https://evil.example/x', 'https://firebasestorage.googleapis.com/v0/b/sleepy-5c962.firebasestorage.app/o/passport_uploads%2Fa%2Fb?alt=media', 'passport_uploads/../x']) {
    await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { passportUrl: bad } });
    assert.equal(d['checkin_guests/' + A].passportUrl, before, bad);
  }
  const good = 'passport_uploads/aaaaaaaa-1111/bbbbbbbb-2222';
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { passportUrl: good, passportScanResult: {} } });
  assert.equal(d['checkin_guests/' + A].passportUrl, good);
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { companionToken: 'g'.repeat(24) } });
  await asA(d, { op: 'set', col: 'checkin_guests', id: A, merge: true, data: { companionToken: 'h'.repeat(24) } });
  assert.equal(d['checkin_guests/' + A].companionToken, 'g'.repeat(24));
});

test('a second-room record is built from the guest\'s own record; nothing else can be written', async () => {
  const d = seed();
  d['reservations/100000001_002'] = { reservationNumber: '100000001_002', roomCode: '6-2', checkin: '2026-10-12', checkout: '2026-10-15', status: 'OK', guest: 'Ada Test' };
  const r = await asA(d, { op: 'set', col: 'checkin_guests', id: NEW, data: { matchedReservationId: '100000001_002', aptId: 'tab-1', manualUnlock: true, name: 'Hacker', submittedAt: { __serverTimestamp: true } } });
  assert.equal(r.ok, true, JSON.stringify(r));
  // the server picks the record's id, whatever the page asked for
  assert.equal(d['checkin_guests/' + NEW], undefined);
  const made = () => Object.keys(d).filter(k => k.startsWith('checkin_guests/') && d[k].matchedReservationId === '100000001_002');
  assert.equal(made().length, 1);
  assert.match(made()[0], /^checkin_guests\/[a-f0-9]{32}$/);
  const n = d[made()[0]];
  assert.deepEqual([n.aptId, n.matchedReservationId, n.name, n.manualUnlock, n.primaryGuestId, n.submittedAt], ['6-2', '100000001_002', 'Ada Test', undefined, A, 'SERVER_TIME']);
  assert.equal((await asA(d, { op: 'set', col: 'checkin_guests', id: 'b'.repeat(32), data: { matchedReservationId: '100000001_002' } })).ok, true);
  assert.equal(made().length, 1, 'asking again does not make a second one');
  denied(await asA(d, { op: 'set', col: 'checkin_guests', id: 'd'.repeat(32), data: { matchedReservationId: '100000002_001' } }));
  const before = JSON.stringify(d['checkin_guests/' + E]);
  denied(await asA(d, { op: 'set', col: 'checkin_guests', id: E, data: { matchedReservationId: '100000001_001' } }));
  denied(await asA(d, { op: 'set', col: 'checkin_guests', id: E, merge: true, data: { name: 'x' } }));
  assert.equal(JSON.stringify(d['checkin_guests/' + E]), before);
});

test('requests: own only, and only open or cancelled', async () => {
  const d = seed();
  const q = await asA(d, { op: 'query', col: 'checkin_requests', where: [['guestId', '==', A]] });
  assert.deepEqual(q.docs.map(x => x.id), ['mine']);
  denied(await asA(d, { op: 'query', col: 'checkin_requests', where: [['guestId', '==', E]] }));
  const add = await asA(d, { op: 'add', col: 'checkin_requests', data: { guestId: A, serviceName: 'Taxi', status: 'DONE', done: true, guestContact: 'x', createdAt: { __serverTimestamp: true } } });
  const made = d['checkin_requests/' + add.id];
  assert.deepEqual([made.status, made.done, made.guestContact, made.createdAt], ['PENDING', false, '+995 555 111 222', 'SERVER_TIME']);
  denied(await asA(d, { op: 'add', col: 'checkin_requests', data: { guestId: E } }));
  denied(await asA(d, { op: 'set', col: 'checkin_requests', id: 'theirs', merge: true, data: { status: 'CANCELLED' } }));
  denied(await asA(d, { op: 'set', col: 'service_requests', id: 'srTheirs', merge: true, data: { status: 'CANCELLED' } }));
  await asA(d, { op: 'set', col: 'checkin_requests', id: 'mine', merge: true, data: { status: 'CANCELLED', guestId: E } });
  assert.deepEqual([d['checkin_requests/mine'].status, d['checkin_requests/mine'].guestId], ['CANCELLED', A]);
  const sr = await asA(d, { op: 'add', col: 'service_requests', data: { guestId: A, service: 'Taxi', guestName: 'Someone Else' } });
  assert.deepEqual([d['service_requests/' + sr.id].guestName, d['service_requests/' + sr.id].guestContact], ['Ada Test', '+995 555 111 222']);
  denied(await asA(d, { op: 'add', col: 'service_requests', data: { guestId: A, note: 'x'.repeat(20000) } }));
});

test('the entrance code only once the guest is let in, and only for their own building', async () => {
  const d = seed();
  const code = async (g, hour) => (await asA(d, { op: 'get', col: 'checkin_type_codes', id: g }, { today: '2026-10-12', hour, minute: 0 })).doc;
  d['hk_status/6-1_2026-10-12'].done = false;
  assert.equal(await code('MAXELA', 10), null);
  assert.equal((await code('MAXELA', 16)).data.entranceCode, '7788');
  assert.equal(await code('FREEDOM', 16), null);
});

test('cleaning status: only for the guest\'s own room, and only whether it is done', async () => {
  const d = seed();
  const mine = await asA(d, { op: 'get', col: 'hk_status', id: '6-1_2026-10-12' });
  assert.deepEqual(mine.doc.data, { done: true });
  const other = await asA(d, { op: 'get', col: 'hk_status', id: 'tab-1_2026-10-12' });
  assert.equal(other.doc, null);
});

test('once the stay is over the guest record can no longer be changed; requests still can', async () => {
  const d = seed();
  const later = { today: '2026-11-20', hour: 16, minute: 0 };
  const r = await runGuestData(fakeCtx(d, later), { guestToken: A, op: 'set', col: 'checkin_guests', id: A, merge: true, data: { agreementSigned: true } }, { ip: '1' });
  assert.deepEqual([r.ok, r.errorCode], [false, 'STAY_OVER']);
  const q = await runGuestData(fakeCtx(d, later), { guestToken: A, op: 'add', col: 'service_requests', data: { guestId: A, note: 'I forgot a bag' } }, { ip: '1' });
  assert.equal(q.ok, true, JSON.stringify(q));
});

test('after the stay, a forged check-out date does not open the old room again', async () => {
  const d = seed();
  Object.assign(d['checkin_guests/' + A], { checkoutDate: '2030-01-01' });
  const r = await runGuestStay(fakeCtx(d, { today: '2026-11-20', hour: 16, minute: 0 }), { guestToken: A }, { ip: '1' });
  assert.equal(r.unlocked, false);
  assert.ok(!JSON.stringify(r).includes('4321'));
});

test('finding a booking by name and date never hands out the phone or the passport', async () => {
  const d = seed();
  const r = await runGuestFind(fakeCtx(d), { name: 'Ada Test', arrival: '2026-10-12' }, { ip: '1' });
  assert.equal(r.found, true);
  assert.equal(r.existing.id, A);
  assert.ok(!JSON.stringify(r).match(/555 111|555111|firebasestorage|long text/), JSON.stringify(r));
  assert.equal(r.existing.passportUrl, 'on-file');
});

test('the server copy of the apartment groups matches the one the pages use', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../shared/apt-arrival.js'), 'utf8');
  const block = src.match(/const KNOWN_ROOM_GROUP = \{([\s\S]*?)\};/)[1];
  for (const [, code, group] of block.matchAll(/'([^']+)':\s*'([^']+)'/g)) assert.equal(roomGroup(code), group, code);
  assert.deepEqual([roomGroup('orb-1'), roomGroup('xcv-2'), roomGroup('vgl-1'), roomGroup('new', 'vgl'), roomGroup('new')], ['ORBELIANI', 'XCV', 'VGL', 'VGL', 'ROOMS']);
});
