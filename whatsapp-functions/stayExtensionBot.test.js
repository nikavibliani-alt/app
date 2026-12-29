'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordOffer, handleAgreement, loadFacts } = require('./stayExtensionBot');
const { oneNightReply } = require('./extension');

const MIN = 60000;
const NOW = Date.parse('2027-12-14T10:00:00Z');
const RES = { reservationNumber: '009000001', roomCode: '6-4', minihotelRoom: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', status: 'OK2', syncSource: 'minihotel_api', source: 'booking', guest: 'Test Guest' };
const FORM = { name: 'Test Guest', aptId: '6-4', contactType: 'wa', contact: '+995 500 00 00 00', arrivalDate: '2027-12-12', matchedReservationId: '009000001' };
const PHONE = '995500000000';

/** Small Firestore stand-in: collections of documents, where() filters, merge writes, transactions. */
function fakeDb(seed = {}) {
  const data = JSON.parse(JSON.stringify(seed));
  const cmp = { '==': (a, b) => a === b, '>=': (a, b) => a >= b, '>': (a, b) => a > b, in: (a, b) => b.includes(a) };
  const val = (v) => (v instanceof Date ? v.getTime() : v);
  const col = (path) => {
    data[path] ||= {};
    const q = (filters) => ({
      where: (f, op, v) => q([...filters, [f, op, v]]), limit: () => q(filters), orderBy: () => q(filters),
      get: async () => { const docs = Object.entries(data[path]).filter(([, r]) => filters.every(([f, op, v]) => cmp[op](val(r[f]), val(v)))).map(([id, r]) => ({ id, data: () => ({ ...r }) })); return { docs, empty: !docs.length, size: docs.length }; },
    });
    return { ...q([]), doc: (id) => ({ id, path: `${path}/${id}`, collection: (c) => col(`${path}/${id}/${c}`), get: async () => ({ exists: !!data[path][id], id, data: () => data[path][id] && { ...data[path][id] } }), set: async (v, o) => { data[path][id] = { ...(o?.merge ? data[path][id] : {}), ...v }; }, update: async (v) => { Object.assign(data[path][id], v); } }) };
  };
  return { data, collection: col, runTransaction: async (fn) => fn({ get: (ref) => ref.get(), set: (ref, v, o) => ref.set(v, o), update: (ref, v) => ref.update(v) }) };
}
const offerSeed = (over = {}) => ({ id: 'o', status: 'offered', phone: PHONE, lang: 'en', guestName: 'Test Guest', reservationNumber: '009000001', roomCode: '6-4', minihotelRoom: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', newCheckout: '2027-12-16', price: 170, offeredAtMs: NOW - 5 * MIN, ...over });
const chat = (...older) => [{ role: 'user', content: 'Yes', timestamp: new Date(NOW) }, { role: 'assistant', content: oneNightReply(170, 'en'), timestamp: new Date(NOW - 5 * MIN) }, ...older];

function setup({ offer = {}, mode = 'auto', guestText = 'Yes', recent = chat(), match = {}, bookings = [RES], sendOk = true, current = true } = {}) {
  const db = fakeDb({ stay_extensions: offer ? { o: offerSeed(offer) } : {}, reservations: Object.fromEntries(bookings.map((b, i) => [`r${i}`, b])) });
  const out = { db, sent: [], alerts: [], finished: 0 };
  out.run = () => handleAgreement({
    db, mode, phone: PHONE, guestText, recentNewestFirst: recent, nowMs: NOW, lastMessageMs: NOW,
    findGuest: async () => ({ form: FORM, reservation: RES, stayEnd: '2027-12-15', ...match }),
    stillCurrent: async () => current,
    send: async (text) => { out.sent.push(text); return { ok: sendOk }; },
    finish: async () => { out.finished += 1; },
    alert: async (a) => { out.alerts.push(a); },
    log: { log() {}, warn() {}, error() {} },
  });
  out.doc = () => db.data.stay_extensions.o;
  return out;
}

test('a clear yes right after the offer: "We\'ll check", 15 minutes on the clock, and the owner knows', async () => {
  const s = setup();
  assert.equal(await s.run(), true);
  assert.deepEqual(s.sent, ["We'll check and get back to you."]);
  assert.equal(s.doc().status, 'agreed');
  assert.equal(s.doc().dueMs, NOW + 15 * MIN);
  assert.equal(s.finished, 1);
  assert.match(s.alerts[0].issue, /agreed to one extra night in Shartava 6-4 \(new checkout 16 Dec\), 170 GEL cash\. The bot extends it at 14:15 unless you write in the chat\./);
  const ka = setup({ offer: { lang: 'ka' }, guestText: 'დიახ', mode: 'approve' });
  await ka.run();
  assert.deepEqual(ka.sent, ['შევამოწმებთ და მოგწერთ.']);
  assert.match(ka.alerts[0].issue, /asks for your tap at 14:15/);
});

test('cases for the owner: the guest hears "We\'ll check", nothing is scheduled, the alert says why', async () => {
  const cases = [
    [{ recent: chat({ role: 'owner', content: 'hi', timestamp: new Date(NOW - 60 * MIN) }) }, /you wrote in this chat in the last 2 hours/],
    [{ recent: chat({ role: 'owner', content: 'The price is the same', timestamp: new Date(NOW - 40 * 60 * MIN) }) }, /or about the extension, price or dates/],
    [{ match: { form: { ...FORM, guestConfirmedCheckout: true } } }, /Checked out/],
    [{ match: { reservation: { ...RES, manualRoom: true } } }, /pinned by hand/],
    [{ bookings: [RES, { ...RES, reservationNumber: '2', checkin: '2027-12-15', checkout: '2027-12-18' }] }, /own room has another booking/],
    [{ match: { reservation: { ...RES, reservationNumber: '7' } } }, /not as it was/],
    [{ match: { stayEnd: '2027-12-18' } }, /not as it was/],
  ];
  for (const [o, why] of cases) {
    const s = setup(o);
    assert.equal(await s.run(), true);
    assert.equal(s.doc().status, 'owner');
    assert.equal(s.sent.length, 1);
    assert.match(s.alerts[0].issue, why);
    assert.match(s.alerts[0].issue, /extend it yourself/i);
  }
  const nobody = setup();
  nobody.db.data.reservations = {};
  await nobody.run();
  assert.equal(nobody.doc().status, 'owner');
});

test('an older message of the owner about something else does not stop it', async () => {
  const s = setup({ recent: chat({ role: 'owner', content: 'Welcome! The wifi is on the page.', timestamp: new Date(NOW - 3 * 60 * MIN) }) });
  await s.run();
  assert.equal(s.doc().status, 'agreed');
});

test('perhaps a yes: one alert to the owner, the bot\'s normal reply goes on', async () => {
  for (const o of [{ guestText: 'ok' }, { guestText: 'Yes, can I pay by card?' }, { recent: [chat()[0], { role: 'assistant', content: 'Cash only, please.', timestamp: new Date(NOW - MIN) }, chat()[1]] }]) {
    const s = setup(o);
    assert.equal(await s.run(), false);
    assert.equal(await s.run(), false);
    assert.equal(s.alerts.length, 1);
    assert.match(s.alerts[0].issue, /may have agreed/);
    assert.equal(s.doc().status, 'offered');
    assert.equal(s.sent.length, 0);
  }
});

test('nothing to do: no offer, an old one, another answer, or a newer message on its way', async () => {
  for (const o of [{ offer: null }, { offer: { offeredAtMs: NOW - 25 * 60 * MIN } }, { offer: { status: 'done' } }, { offer: { phone: '1' } }, { guestText: 'what is the wifi?' }]) {
    const s = setup(o);
    assert.equal(await s.run(), false);
    assert.equal(s.sent.length + s.alerts.length, 0);
  }
  const newer = setup({ current: false });
  assert.equal(await newer.run(), true);
  assert.equal(newer.doc().status, 'offered');
  assert.equal(newer.sent.length, 0);
});

test('"We\'ll check" did not reach the guest: the owner takes over', async () => {
  const s = setup({ sendOk: false });
  await s.run();
  assert.equal(s.doc().status, 'owner');
  assert.match(s.alerts[0].issue, /did not reach the guest/);
});

test('recordOffer: one document per booking and night; a running extension is never reset', async () => {
  const db = fakeDb();
  const input = { phone: PHONE, lang: 'ka', guestName: 'Test Guest', reservation: RES, offer: { checkout: '2027-12-15', newCheckout: '2027-12-16', price: 170 }, nowMs: NOW };
  await recordOffer(db, input);
  const doc = db.data.stay_extensions['009000001_2027-12-15'];
  assert.equal(doc.status, 'offered');
  assert.equal(doc.minihotelRoom, 'M-6-4');
  doc.status = 'agreed';
  await recordOffer(db, { ...input, offer: { ...input.offer, price: 180 } });
  assert.equal(doc.status, 'agreed');
  await recordOffer(db, { ...input, reservation: null });
  assert.equal(Object.keys(db.data.stay_extensions).length, 1);
});

test('loadFacts: the runner\'s own reading of the booking, the form and the chat', async () => {
  const msgs = `whatsapp_conversations/${PHONE}/messages`;
  const db = fakeDb({ reservations: { a: RES, b: { ...RES, reservationNumber: '2', roomCode: '6-1' } }, checkin_guests: { f: FORM } });
  db.data[msgs] = { 1: { role: 'user', content: 'Yes', timestamp: new Date(NOW) }, 2: { role: 'user', content: 'Thanks', timestamp: new Date(NOW + MIN) }, 3: { role: 'owner', content: 'x', timestamp: new Date(NOW - MIN) } };
  const x = { ...offerSeed(), agreedAtMs: NOW };
  const f = await loadFacts(db, x, async () => ({ form: FORM, reservation: RES }));
  assert.equal(f.reservation.reservationNumber, '009000001');
  assert.equal(f.sameNumber.length, 1);
  assert.equal(f.bookings.length, 2);
  assert.equal(f.ownerWrote, false, 'before the yes: checked when the guest agreed');
  assert.deepEqual(f.guestTexts, ['Thanks']);
  db.data[msgs][4] = { role: 'owner', content: 'x', timestamp: new Date(NOW + MIN) };
  assert.equal((await loadFacts(db, x, async () => null)).ownerWrote, true);
});

// ---- 29 Dec 2026 (owner): the owner extends in MiniHotel by hand
test('manual: the guest agrees: "We\'ll confirm the extension...", one push to the owner with everything needed', async () => {
  for (const guestText of ['Yes', 'ok']) {
    const s = setup({ mode: 'manual', guestText });
    assert.equal(await s.run(), true);
    assert.deepEqual(s.sent, ["We'll confirm the extension as soon as we check the system."]);
    assert.equal(s.doc().status, 'waiting_owner');
    assert.equal(s.doc().dueMs, undefined);
    assert.equal(s.alerts.length, 1);
    assert.equal(s.alerts[0].pushOnly, true);
    assert.equal(s.alerts[0].urgent, undefined);
    assert.equal(s.alerts[0].issue, 'Shartava 6-4, checkout 15 Dec to 16 Dec, 170 GEL cash. The guest agreed. Extend it in MiniHotel and run the sync, then the bot confirms to the guest.');
  }
  const ka = setup({ mode: 'manual', offer: { lang: 'ka' }, guestText: 'დიახ' });
  await ka.run();
  assert.deepEqual(ka.sent, [require('./stayExtension').AGREED_TEXT.ka]);
});

test('manual: the cases that stopped the automatic change do not matter, the owner decides; the own room is in the push', async () => {
  for (const o of [{ match: { reservation: { ...RES, manualRoom: true } } }, { recent: chat({ role: 'owner', content: 'The price is the same', timestamp: new Date(NOW - 60 * MIN) }) }, { match: null }]) {
    const s = setup({ mode: 'manual', ...o });
    await s.run();
    assert.equal(s.doc().status, 'waiting_owner');
  }
  const note = 'Own room 6-4 has another booking from 15 Dec: move that booking to a free Superior apartment (free: 6-1).';
  const s = setup({ mode: 'manual', offer: { roomNote: note } });
  await s.run();
  assert.ok(s.alerts[0].issue.includes(`The guest agreed. ${note} Extend it in MiniHotel`));
});

test('manual: a booking the sync can not show (gone, changed, Airbnb): the guest gets the same reply, the owner confirms', async () => {
  for (const bookings of [[], [{ ...RES, checkout: '2027-12-18' }], [{ ...RES, syncSource: 'airbnb_ical' }]]) {
    const s = setup({ mode: 'manual', bookings });
    await s.run();
    assert.equal(s.doc().status, 'owner');
    assert.equal(s.sent.length, 1);
    assert.match(s.alerts[0].issue, /The bot can't confirm this one: please tell the guest yourself\./);
  }
});

test('loadBooking: what the runner reads while it waits for the sync', async () => {
  const { loadBooking } = require('./stayExtensionBot');
  const db = fakeDb({ reservations: { a: { ...RES, checkout: '2027-12-16' } } });
  db.data[`whatsapp_conversations/${PHONE}/messages`] = { 1: { role: 'owner', content: 'before', timestamp: new Date(NOW - MIN) }, 2: { role: 'owner', content: 'done, extended', timestamp: new Date(NOW + MIN) } };
  assert.deepEqual(await loadBooking(db, { ...offerSeed(), agreedAtMs: NOW }), { checkout: '2027-12-16', ownerTexts: ['done, extended'] });
  // The owner moved the guest to another room: still the same booking.
  db.data.reservations.a.roomCode = '6-1';
  assert.equal((await loadBooking(db, { ...offerSeed(), agreedAtMs: NOW })).checkout, '2027-12-16');
  db.data.reservations.a.status = 'CANCELLED';
  assert.equal((await loadBooking(db, { ...offerSeed(), agreedAtMs: NOW })).checkout, null);
});

test('manual: a booking found without a form has its room in small letters: still the same booking', async () => {
  const s = setup({ mode: 'manual', offer: { roomCode: 'a-4' }, bookings: [{ ...RES, roomCode: 'A-4' }] });
  await s.run();
  assert.equal(s.doc().status, 'waiting_owner');
});

test('manual: the push shows the other booking in the own room before the 180 letter limit of a push', async () => {
  const { cleanParam } = require('./ownerAlert');
  const roomNote = 'Own room 6-4 has another booking from 15 Dec: move that booking to a free Superior apartment (free: 6-1).';
  const s = setup({ mode: 'manual', offer: { roomNote } });
  await s.run();
  const push = cleanParam(`A Rather Long Guest Name: ${s.alerts[0].issue}`, s.alerts[0].maxLength, '');
  assert.ok(push.includes(roomNote) && push.endsWith('then the bot confirms to the guest.'), push);
});

test('manual: "ok" to another message of the owner is not a yes to the offer; a clear yes to the owner still is', async () => {
  const [guest, offered] = chat();
  const owner = [guest, { role: 'owner', content: 'The cleaner comes at 11', timestamp: new Date(NOW - MIN) }, offered];
  const ok = setup({ mode: 'manual', guestText: 'ok', recent: owner });
  assert.equal(await ok.run(), false);
  assert.equal(ok.sent.length, 0);
  assert.equal(ok.doc().status, 'offered');
  assert.match(ok.alerts[0].issue, /may have agreed/);
  const yes = setup({ mode: 'manual', guestText: 'yes', recent: owner });
  assert.equal(await yes.run(), true);
});
