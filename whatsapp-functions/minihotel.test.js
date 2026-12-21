'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSavePayload, fingerprint, changedFields, liveCheck, createMiniHotel } = require('./minihotel');

// Invented booking, in the shape MiniHotel gives (GET /api/Reservations/{number}).
const booking = (over = {}, member = {}) => ({
  reservationId: '009000001', arrival: '2027-12-12T14:00:00', departure: '2027-12-15T12:00:00', status: 'OK2', firstName: 'Test', lastName: 'Guest',
  companyName: '', idNumber: '', guestType: 0, vatNumber: '', companyNumber: '', address: 'Test street 1', address2: '', state: '', city: 'Testville', country: 'GE', zip: ' ',
  email: 'guest@example.com', phone: '500000000', language: 'ENG', source: 'BOOKING', meal: 'RO', user: 'x', hasInvoiceIssued: false, hasReceiptIssued: false,
  pricing: { priceList: 'GEL', vatIncluded: false, manualTotal: 0, manualRate: 0, discountAmount: 0, discountPercentage: 0, current: { amount: 600, currency: 'GEL' } },
  members: [{
    serialId: '00001', room: 'M-6-4', roomType: 'MAXELA', arrival: '2027-12-12T00:00:00', departure: '2027-12-15T00:00:00', firstName: 'Test', lastName: 'Guest', idType: null, idNumber: '', birthDate: null,
    phone: '', email: '', meal: 'RO', guests: { adults: 2, youth: 0, children: 1, babies: 0 }, manualTotal: 0, siba: null, hasTransactions: false, linkToGuestAccount: 'https://x/?t=1', eTuristVoucher: [], province: null,
    guestDetails: [], status: ' ', country: null, visitPurpose: null, placeOfOrigin: null, destination: null, cityOfResidence: null, totalDebit: 0, totalCredit: 0, roomChargeOnMemberFolio: false, roomChargeInvoiced: false, memberRemarks: ' ',
    mealsByDay: [{ date: '20271212', meal: 'RO' }, { date: '20271213', meal: 'RO' }, { date: '20271214', meal: 'BB' }], ...member,
  }],
  remarks: { printed: 'p', nonPrinted: 'np', housekeeper: 'hk', ota: 'late arrival' }, creditCard: null, agentVoucher: null,
  dynamicFields: { dynamicField1: 'a', dynamicField2: null, dynamicField3: null, dynamicField4: null, dynamicField5: null }, cardToken: null, totalDebit: 600, totalCredit: 0, linkToMainAccount: 'https://x/?t=2', ...over,
});

test('buildSavePayload: the request MiniHotel\'s own page sends, only the checkout moved, the price kept', () => {
  const p = buildSavePayload(booking(), '2027-12-16');
  assert.equal(p.rooms[0].checkIn, '2027-12-12');
  assert.equal(p.rooms[0].checkOut, '2027-12-16');
  assert.equal(p.rooms[0].number, 'M-6-4');
  assert.deepEqual(p.rooms[0].mealsByDay.at(-1), { date: '20271215', meal: 'BB' }, 'the new night has the last night\'s meal');
  assert.equal(p.bypassPriceCalculation, true, 'keep the current price');
  assert.deepEqual(p.charges, { priceList: 'GEL', vatIncluded: false, manualPrice: { manualPricePerNight: null, manualTotal: null }, discounts: {} });
  assert.deepEqual(p.rooms[0].guests, { adults: 2, childs: 1, babies: 0, youth: 0 });
  assert.equal(p.phoneNumber, '500000000');
  assert.equal(p.mealArrangement, 'RO');
  assert.equal(p.arrivalTime, '14:00');
  assert.equal(p.departureTime, '12:00');
  assert.deepEqual(p.remarks, { printed: 'p', nonPrinted: 'np', housekeeping: 'hk', otaRemarks: 'late arrival' });
  assert.equal(p.zipCode, ' ');
  assert.equal('voucher' in p, false);
  assert.equal('departure' in p.rooms[0] || 'room' in p.rooms[0], false);
  assert.equal(p.totalDebit, 600);
});

test('buildSavePayload: moving back drops the extra night\'s meal; a manual price and a saved card stay as the page sends them', () => {
  const back = buildSavePayload(booking({ departure: '2027-12-16T12:00:00' }, { departure: '2027-12-16T00:00:00', mealsByDay: [12, 13, 14, 15].map((d) => ({ date: `202712${d}`, meal: 'RO' })) }), '2027-12-15');
  assert.deepEqual(back.rooms[0].mealsByDay.map((m) => m.date), ['20271212', '20271213', '20271214']);
  const manual = buildSavePayload(booking({ pricing: { priceList: 'GEL', vatIncluded: true, manualTotal: 500, manualRate: 0, discountAmount: 0, discountPercentage: 10 } }), '2027-12-16');
  assert.deepEqual(manual.charges, { priceList: 'GEL', vatIncluded: true, manualPrice: { manualPricePerNight: null, manualTotal: 500 }, discounts: { percentage: 10 } });
  const card = buildSavePayload(booking({ creditCard: { cardNumber: 'XXXXXXXXXXXX0000', isEncrypted: true, expiryDate: '01/2030', cvv: null, isPelecardLocked: false }, cardToken: { lastFourDigits: '0000' } }), '2027-12-16');
  assert.deepEqual(card.creditCardDetails, { number: '0000', expirationDate: '01/2030', cvv: null, isPelecardLocked: false });
  assert.deepEqual(card.cardToken, { lastFourDigits: '0000' });
});

test('changedFields: only the dates may differ; links and the user name are ignored', () => {
  const before = fingerprint(booking());
  const moved = booking({ departure: '2027-12-16T12:00:00', user: 'bot', linkToMainAccount: 'https://x/?t=9' }, { departure: '2027-12-16T00:00:00', linkToGuestAccount: 'https://x/?t=8', mealsByDay: [] });
  assert.deepEqual(changedFields(before, fingerprint(moved)), []);
  assert.deepEqual(changedFields(before, fingerprint({ ...moved, phone: '' })), ['phone']);
  assert.deepEqual(changedFields(before, fingerprint({ ...moved, pricing: { ...moved.pricing, current: { amount: 800, currency: 'GEL' } } })), ['pricing']);
  assert.doesNotMatch(JSON.stringify(before), /Test|example|500000000/, 'no guest data in the fingerprint');
});

// The save MiniHotel's own page sent in the test with the owner (21 Dec 2026, invented test booking; the price answer aside).
test('buildSavePayload: equal to the request recorded from MiniHotel\'s page', () => {
  const read = booking({ status: 'OK', address: '', city: '', country: ' ', email: '', phone: '', source: ' ', remarks: { printed: '', nonPrinted: '', housekeeper: '', ota: '' }, dynamicFields: null, totalDebit: 270 },
    { room: '0-5', guests: { adults: 2, youth: 0, children: 0, babies: 0 }, mealsByDay: [{ date: '20271212', meal: 'RO' }, { date: '20271213', meal: 'RO' }, { date: '20271214', meal: 'RO' }] });
  assert.deepEqual(buildSavePayload(read, '2027-12-15'), {
    reservationId: '009000001', guestType: 0, firstName: 'Test', lastName: 'Guest', status: 'OK', idNumber: '', language: 'ENG', vatNumber: '', companyNumber: '', phoneNumber: '', email: '', city: '', country: null, address: '',
    mealArrangement: 'RO', source: null, agent: null, arrivalTime: '14:00', departureTime: '12:00',
    rooms: [{ firstName: 'Test', lastName: 'Guest', meal: 'RO', mealsByDay: [{ date: '20271212', meal: 'RO' }, { date: '20271213', meal: 'RO' }, { date: '20271214', meal: 'RO' }], guests: { adults: 2, childs: 0, babies: 0, youth: 0 }, guestDetails: [], manualPrice: null, province: null, email: null, phone: null, birthDate: null, idType: null, passport: null, onCreateUpdate: { welcomeNote: null }, siba: { documentType: null, residenceCountry: null, issuingCountry: null }, serialId: '00001', hasTransactions: null, linkToGuestAccount: 'https://x/?t=1', eTuristVoucher: [{ number: null, value: null, currency: null }], status: ' ', country: null, visitPurpose: null, placeOfOrigin: null, destination: null, cityOfResidence: null, totalDebit: 0, totalCredit: 0, roomChargeOnMemberFolio: false, roomChargeInvoiced: false, memberRemarks: ' ', checkIn: '2027-12-12', checkOut: '2027-12-15', number: '0-5' }],
    charges: { priceList: 'GEL', vatIncluded: false, manualPrice: { manualPricePerNight: null, manualTotal: null }, discounts: {} },
    remarks: { printed: '', nonPrinted: '', housekeeping: '', otaRemarks: '' }, creditCardDetails: { number: null, expirationDate: null, cvv: null, isPelecardLocked: false }, bypassPriceCalculation: true,
    dynamicFields: { dynamicField1: null, dynamicField2: null, dynamicField3: null, dynamicField4: null, dynamicField5: null }, cardToken: null, companyName: '', address2: '', state: null, zipCode: ' ', totalDebit: 270, totalCredit: 0,
  });
});

const row = (reservationNumber, roomNumber, checkIn, checkOut, over = {}) => ({ reservationNumber, roomNumber, checkIn, checkOut, status: 'OK2', roomType: 'MAXELA', firstName: 'A', lastName: 'B', ...over });
const want = { reservationNumber: '009000001', room: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', newCheckout: '2027-12-16' };
const own = row('009000001', 'M-6-4', '20271212', '20271215');

test('liveCheck: free only when the guest\'s own room is free that night and the booking is unchanged', () => {
  const ok = liveCheck([own, row('2', 'M-6-1', '20271215', '20271218'), row('3', 'M-6-4', '20271216', '20271218'), row('4', 'M-6-4', '20271215', '20271218', { status: 'CL' })], booking(), want);
  assert.deepEqual(ok, { ok: true });
  const no = (rows, b = booking()) => liveCheck(rows, b, want).reason;
  assert.equal(no([own, row('2', 'M-6-4', '20271215', '20271218')]), 'own_room_taken');
  assert.equal(no([own, row('2', 'M-6-4', '20271215', '20271216', { firstName: 'fake', lastName: 'fake', status: 'OK' })]), 'own_room_taken', 'a block counts');
  assert.equal(no([own, row('2', 'M-6-4', '20271215', '20271216', { status: 'WL' })]), 'own_room_taken');
  assert.equal(no([own, row('2', '', '20271215', '20271216')]), 'unassigned_booking', 'a booking of the category without a room yet');
  assert.equal(no([row('2', 'M-6-1', '20271215', '20271218')]), 'booking_not_found');
  assert.equal(no([own, row('009000001', 'M-6-1', '20271212', '20271215')]), 'several_rooms');
  assert.equal(no([{ ...own, roomNumber: 'M-6-1' }]), 'booking_changed');
  assert.equal(no([{ ...own, checkOut: '20271214' }]), 'booking_changed');
  assert.equal(no([{ ...own, status: 'CL' }]), 'booking_changed');
  assert.equal(no([own], booking({ hasInvoiceIssued: true })), 'invoice_issued');
  assert.equal(no([own], booking({ agentVoucher: { agentCode: 'X' } })), 'agent_booking');
  assert.equal(no([own], booking({}, { guestDetails: [{ name: 'x' }] })), 'guest_details', 'details we could not send back');
  assert.equal(no([own], booking({}, { eTuristVoucher: [{ number: '1' }] })), 'guest_details');
  assert.equal(no([own], booking({ departure: '2027-12-14T12:00:00' })), 'booking_changed');
  assert.equal(no([own], { ...booking(), members: [...booking().members, ...booking().members] }), 'several_rooms');
});

/** Fake MiniHotel server: login page, redirects with cookies, the API. */
function fakeServer({ loginOk = true, put = { status: 200, body: '"Ok"' } } = {}) {
  const calls = [];
  const res = (status, body, headers = {}, cookies = []) => ({ status, ok: status < 400, headers: { get: (k) => headers[k.toLowerCase()] ?? null, getSetCookie: () => cookies }, text: async () => body, json: async () => JSON.parse(body) });
  const fetch = async (url, o = {}) => {
    calls.push({ url: String(url), method: o.method || 'GET', cookie: o.headers?.Cookie || '', body: o.body });
    const u = new URL(url);
    if (u.host === 'login.minihotel.cloud' && (o.method || 'GET') === 'GET') return res(200, '<input id="__VIEWSTATE" value="v" /><input id="__VIEWSTATEGENERATOR" value="g" /><input id="__EVENTVALIDATION" value="e&amp;1" />', {}, ['LB=1; path=/']);
    if (u.host === 'login.minihotel.cloud') return loginOk ? res(302, '', { location: 'https://emea5.hotelpms.cloud/Home/dashboard.aspx' }) : res(200, 'wrong');
    if (u.pathname === '/Home/dashboard.aspx') return res(200, 'home', {}, ['ASP.NET_SessionId=s1; path=/; HttpOnly']);
    if (u.pathname === '/api/Reservations/RoomAvailable') return res(200, '{"available":true}');
    if (u.pathname === '/api/Reservations') return res(200, JSON.stringify({ reservations: [own] }));
    if ((o.method || 'GET') === 'PUT') return res(put.status, put.body);
    return res(200, JSON.stringify(booking()));
  };
  return { fetch, calls };
}
const creds = { hotel: 'h', user: 'u', pass: 'p&1' };

test('createMiniHotel: signs in once, keeps the session cookie, reads and saves', async () => {
  const s = fakeServer();
  const mh = createMiniHotel({ ...creds, fetch: s.fetch });
  assert.equal((await mh.booking('009000001')).status, 'OK2');
  assert.equal((await mh.list('2027-12-14', '2027-12-17')).length, 1);
  assert.equal(await mh.roomAvailable({ arrival: '2027-12-12', departure: '2027-12-16', room: 'M-6-4', reservationNumber: '009000001' }), true);
  await mh.save('009000001', { a: 1 });
  assert.equal(s.calls.filter((c) => c.method === 'POST').length, 1, 'one sign-in');
  const form = new URLSearchParams(s.calls.find((c) => c.method === 'POST').body);
  assert.equal(form.get('txt_password'), 'p&1');
  assert.equal(form.get('__EVENTVALIDATION'), 'e&1');
  const put = s.calls.find((c) => c.method === 'PUT');
  assert.match(put.cookie, /ASP\.NET_SessionId=s1/);
  assert.doesNotMatch(put.cookie, /LB=1/, 'cookies stay with their site');
});

test('createMiniHotel: a failed sign-in or save is an error without the password or guest data', async () => {
  await assert.rejects(createMiniHotel({ ...creds, fetch: fakeServer({ loginOk: false }).fetch }).booking('1'), (e) => /sign-in failed/.test(e.message) && !/p&1/.test(e.message));
  await assert.rejects(createMiniHotel({ ...creds, fetch: fakeServer({ put: { status: 500, body: 'Test Guest boom' } }).fetch }).save('1', {}), (e) => /HTTP 500/.test(e.message) && !/Test Guest/.test(e.message));
  await assert.rejects(createMiniHotel({ ...creds, fetch: fakeServer({ put: { status: 200, body: '{"message":"overbooking"}' } }).fetch }).save('1', {}), /refused/);
  assert.throws(() => createMiniHotel({ hotel: '', user: 'u', pass: 'p' }), /MINIHOTEL_EXTEND/);
});
