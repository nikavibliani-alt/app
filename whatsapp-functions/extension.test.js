'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extensionResult, runExtensionTool, extensionPush, enforceExtensionReply, sentExtensionReply, nightStates, nameAskedIn, CHECK_WITH_HOST, CHECK_EXTENSION_TOOL,
} = require('./extension');

const NOW = Date.parse('2027-12-09T08:00:00Z'); // 12:00 in Tbilisi
const deals = {
  genius_pct: 10,
  types: {
    ROOMS: { label: 'Triple Room with Private Bathroom', quote: true, max_guests: 4 },
    MAXELA: { label: 'Superior Apartment', quote: true, max_guests: 6 },
    BIG_APT: { label: 'Three-Bedroom Deluxe Apartment', quote: true, max_guests: 11 },
  },
};
const nightsFrom = (from, n, extra = {}) => Object.fromEntries(Array.from({ length: n }, (_, i) => {
  const d = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10);
  return [d, { free: 2, rateGel: 200, ...(extra[d] || {}) }];
}));
// The bookings of every room: only the guest's own one (room 6-4).
const OWN_BOOKING = [{ roomCode: '6-4', checkin: '2027-12-12', checkout: '2027-12-15', status: 'OK' }];
const data = (extra = {}, updatedMinutesAgo = 5) => ({
  deals,
  rates: { MAXELA: { updatedAt: new Date(NOW - updatedMinutesAgo * 60000).toISOString(), nights: nightsFrom('2027-12-10', 30, extra) } },
  bookings: OWN_BOOKING,
});
const stay = { roomCode: '6-4', checkout: '2027-12-15', guests: 1, unitType: 'superior', categoryRooms: ['6-1', '6-2', '6-4', '7-1'] };

test('all extra nights free: the exact price reply with the link, and the owner is told the link was sent', () => {
  const out = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, stay, data(), NOW);
  const link = 'https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=2027-12-15&checkout=2027-12-18&group_adults=1&no_rooms=1';
  assert.equal(out.result.available, true);
  assert.equal(out.result.replyEnglish, `Good news, those nights are available. On Booking.com it's about 540–600 GEL for 3 nights (the lower price is for Booking members, in the app). You can book the extra nights here: ${link}. Please choose "Superior Apartment" there, and send us a message once it's booked so we can keep you in the same apartment.`);
  assert.equal(out.result.replyGeorgian, `კარგი ამბავია, ეს ღამეები თავისუფალია. Booking.com-ზე 3 ღამე დაახლოებით 540–600 ლარი ღირს (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში). დამატებითი ღამეების დაჯავშნა შეგიძლიათ აქ: ${link} გთხოვთ, იქ აირჩიოთ „Superior Apartment“ და დაჯავშნის შემდეგ მოგვწეროთ, რათა იმავე ბინაში დაგტოვოთ.`);
  assert.doesNotMatch(out.result.replyGeorgian, /!|—/);
  assert.equal(out.alert.ok, true);
  assert.equal(out.alert.issue, 'Stay extension: current checkout 15 Dec, extra nights 15 Dec to 17 Dec (new checkout 18 Dec), Superior Apartment, about 540–600 GEL. Guest was sent the link to book the extension.');
  assert.equal(out.staleMinutes, null);
});

test('a number of extra nights gives the new checkout', () => {
  const out = extensionResult({ newCheckOut: '', extraNights: 2, guests: 0 }, stay, data(), NOW);
  assert.match(out.result.replyEnglish, /for 2 nights/);
  assert.match(out.result.replyEnglish, /checkin=2027-12-15&checkout=2027-12-17/);
});

test('a closed or taken night: "check with the host" and each night\'s state for the owner', () => {
  const out = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, stay, data({ '2027-12-16': { closed: true }, '2027-12-17': { free: 0 } }), NOW);
  assert.equal(out.result.available, false);
  assert.equal(out.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(out.result.replyGeorgian, 'შევამოწმებთ და მოგწერთ.');
  assert.doesNotMatch(JSON.stringify(out.result), /GEL|ლარი|booking\.com/);
  assert.equal(out.alert.ok, false);
  assert.equal(out.alert.issue, 'Stay extension, the bot said it will check with you: current checkout 15 Dec, extra nights 15 Dec free, 16 Dec closed, 17 Dec taken (new checkout 18 Dec), Superior Apartment. Reason: a night is closed.');
  assert.equal(out.alert.pushBody, 'Extra nights 15 Dec free, 16 Dec closed, 17 Dec taken, a night is closed. Bot said it will check with you.');
  assert.ok(extensionPush(out.alert, { guestName: 'Test Guest', roomCode: '6-4', phone: '' }).body.length < 180);
});

test('the minimum stay, closed to arrival or departure, too many guests: check with the host', () => {
  const two = extensionResult({ newCheckOut: '2027-12-17', extraNights: 0, guests: 0 }, stay, data({ '2027-12-15': { minNights: 3 } }), NOW);
  assert.equal(two.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.match(two.alert.issue, /extra nights 15 Dec free, 16 Dec free \(new checkout 17 Dec\).*Reason: the extension is shorter than the minimum stay \(3 nights\)\./);
  const arrival = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, stay, data({ '2027-12-15': { closedArrival: true } }), NOW);
  assert.match(arrival.alert.issue, /Reason: 15 Dec is closed to arrival\./);
  const departure = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, stay, data({ '2027-12-18': { closedDeparture: true } }), NOW);
  assert.match(departure.alert.issue, /Reason: 18 Dec is closed to departure\./);
  const many = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, { ...stay, guests: 7 }, data(), NOW);
  assert.match(many.alert.issue, /Reason: 7 guests is more than the Superior Apartment fits \(6\)\./);
});

test('price data older than 30 minutes: check with the host, no price, staleMinutes for the hourly alert', () => {
  const out = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, stay, data({}, 45), NOW);
  assert.equal(out.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(out.staleMinutes, 45);
  assert.match(out.alert.issue, /extra nights 15 Dec free, 16 Dec free, 17 Dec free .*Reason: the price data is 45 minutes old\./);
});

test('booking not matched: ask for the full name first, then (still not found) check with the host', () => {
  const unmatched = { roomCode: '', checkout: '', guests: 0, unitType: null };
  const first = extensionResult({ newCheckOut: '', extraNights: 0 }, unmatched, {}, NOW);
  assert.equal(first.result.needName, true);
  assert.match(first.result.note, /Could you send me the full name on your booking and until which date you would like to stay\? \(Georgian: გთხოვთ, მოგვწეროთ ჯავშანზე მითითებული სრული სახელი და რომელ რიცხვამდე გსურთ დარჩენა\.\)/);
  assert.equal(first.alert, null);
  const withDate = extensionResult({ newCheckOut: '2027-12-19', extraNights: 0 }, unmatched, {}, NOW);
  assert.match(withDate.result.note, /Ask only, in one short message: Could you send me the full name on your booking\? \(Georgian: გთხოვთ, მოგვწეროთ ჯავშანზე მითითებული სრული სახელი\.\)/);
  const out = extensionResult({ newCheckOut: '2027-12-19', extraNights: 0, guests: 0 }, { ...unmatched, nameAsked: true }, {}, NOW);
  assert.equal(out.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(out.alert.issue, 'Stay extension, the bot said it will check with you: new checkout 19 Dec. Reason: the guest\'s booking is not matched, also not by the name they were asked for, so the nights were not checked.');
  assert.equal(out.alert.pushBody, 'New checkout 19 Dec, booking not found. Bot said it will check with you.');
  assert.match(extensionResult({ newCheckOut: '' }, { ...unmatched, nameAsked: true }, {}, NOW).alert.issue, /new checkout not given/);
  assert.equal(nameAskedIn(['Could you send me the full name on your booking (or your booking dates)?']), true);
  assert.equal(nameAskedIn(['გთხოვთ, მოგვწეროთ ჯავშანზე მითითებული სრული სახელი.']), true);
  assert.equal(nameAskedIn(['Until which date would you like to stay?']), false);
});

test('no date, a date that is not later, no guest count: the model is told what to ask', () => {
  assert.equal(extensionResult({ newCheckOut: '', extraNights: 0 }, stay, data(), NOW).result.needDate, true);
  const earlier = extensionResult({ newCheckOut: '2027-12-15', extraNights: 0 }, stay, data(), NOW);
  assert.equal(earlier.result.notLater, true);
  assert.equal(earlier.alert, null);
  assert.equal(extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, { ...stay, guests: 0 }, data(), NOW).result.needGuests, true);
  assert.equal(extensionResult({ newCheckOut: '2027-12-18', extraNights: 0, guests: 2 }, { ...stay, guests: 0 }, data(), NOW).result.available, true);
});

test('only the guest\'s own unit type is checked', () => {
  const rates = { ...data().rates, ROOMS: { updatedAt: new Date(NOW).toISOString(), nights: nightsFrom('2027-12-10', 30, { '2027-12-16': { free: 0 } }) } };
  const room = extensionResult({ newCheckOut: '2027-12-18', extraNights: 0 }, { ...stay, roomCode: '0-2', unitType: 'triple' }, { deals, rates }, NOW);
  assert.match(room.alert.issue, /16 Dec taken, 17 Dec free .*Triple Room with Private Bathroom/);
  assert.equal(extensionResult({ newCheckOut: '2027-12-18', extraNights: 0 }, stay, { deals, rates }, NOW).result.available, true);
});

test('runExtensionTool loads only when it can check, and never throws', async () => {
  let loads = 0;
  const ok = await runExtensionTool({ newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }, { stay, load: async () => { loads += 1; return data(); }, nowMs: NOW });
  assert.equal(ok.result.available, true);
  assert.equal(loads, 1);
  await runExtensionTool({ newCheckOut: '2027-12-18' }, { stay: {}, load: async () => { loads += 1; return data(); }, nowMs: NOW });
  assert.equal(loads, 1);
  const failed = await runExtensionTool({ newCheckOut: '2027-12-18' }, { stay, load: async () => { throw new Error('boom'); }, nowMs: NOW });
  assert.equal(failed.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(failed.alert.ok, false);
});

test('enforceExtensionReply: the exact reply first, late checkout wording replaced, other answers kept', () => {
  const ext = extensionResult({ newCheckOut: '2027-12-18' }, stay, data(), NOW).result;
  const late = 'Let me check availability based on the next guest arrival and I will get back to you shortly.';
  assert.equal(enforceExtensionReply(late, ext), ext.replyEnglish);
  const mixed = `Good news, those nights are available! On Booking.com it's 540 GEL.\n\nYes, there is parking nearby.`;
  assert.equal(enforceExtensionReply(mixed, ext), `${ext.replyEnglish}\n\nYes, there is parking nearby.`);
  assert.equal(enforceExtensionReply('კარგი ამბავია, ეს ღამეები თავისუფალია.', ext), ext.replyGeorgian);
  assert.equal(enforceExtensionReply('Until which date would you like to stay?', ext), 'Until which date would you like to stay?');
  assert.equal(enforceExtensionReply(late, null), late);
  assert.equal(sentExtensionReply(ext.replyGeorgian, ext), true);
  assert.equal(sentExtensionReply('Until which date would you like to stay?', ext), false);
});

test('extensionPush and nightStates', () => {
  const out = extensionResult({ newCheckOut: '2027-12-18' }, stay, data(), NOW);
  assert.deepEqual(extensionPush(out.alert, { guestName: 'Test Guest', roomCode: '6-4', phone: '+995 500 00 0000' }), {
    title: 'Stay extension: Shartava 6-4',
    body: 'Test Guest: Extra nights 15 Dec to 17 Dec (new checkout 18 Dec), about 540–600 GEL. Guest was sent the link to book the extension.',
    url: '/checkin-admin',
    tag: 'wa-extension-000000',
  });
  assert.deepEqual(nightStates(['2027-12-15', '2027-12-16'], { '2027-12-15': { free: 1 } }), [{ date: '2027-12-15', state: 'free' }, { date: '2027-12-16', state: 'no data' }]);
  assert.deepEqual(CHECK_EXTENSION_TOOL.input_schema.required, ['newCheckOut', 'extraNights', 'guests']);
});

test('one extra night (13 Dec): no 2-night minimum, the cash price, and the cash is left in the apartment', () => {
  for (const input of [{ newCheckOut: '', extraNights: 1, guests: 0 }, { newCheckOut: '2027-12-16', extraNights: 0, guests: 0 }]) {
    const out = extensionResult(input, stay, data(), NOW);
    assert.equal(out.result.available, true);
    assert.equal(out.result.replyEnglish, 'It should be free, but we need to check. If it is, it will cost 170 GEL, cash only, you can leave the amount in the apartment on checkout day.', 'Booking.com 200 GEL minus 15%');
    assert.equal(out.result.replyGeorgian, 'სავარაუდოდ, თავისუფალია, უნდა გადავამოწმოთ. თუ დადასტურდა, ღირებულება იქნება 170 ლარი, მხოლოდ ნაღდი ანგარიშსწორებით, თანხა შეგიძლიათ ბინაში დატოვოთ გასვლის დღეს.');
    assert.doesNotMatch(out.result.replyGeorgian + out.result.replyEnglish, /!|—|booking\.com/i);
    assert.deepEqual(out.alert, { ok: true, issue: 'One extra night 15 Dec (new checkout 16 Dec), Superior Apartment, 170 GEL, cash left in the apartment, confirm with the guest.', pushBody: 'One extra night 15 Dec (new checkout 16 Dec), Superior Apartment, 170 GEL, cash left in the apartment, confirm with the guest.' });
    assert.ok(extensionPush(out.alert, { guestName: 'Test Guest', roomCode: '6-4', phone: '' }).body.length <= 180);
  }
  const odd = extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, stay, data({ '2027-12-15': { rateGel: 213 } }), NOW);
  assert.match(odd.result.replyEnglish, /it will cost 181 GEL/, '213 minus 15% = 181.05, rounded');
});

test('one extra night taken or closed: "already taken" and a normal alert; other problems: check with the host', () => {
  for (const [night, state] of [[{ free: 0 }, 'taken'], [{ closed: true }, 'closed']]) {
    const out = extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, stay, data({ '2027-12-15': night }), NOW);
    assert.equal(out.result.replyEnglish, 'Sorry, that night is already taken.');
    assert.equal(out.result.replyGeorgian, 'სამწუხაროდ, ეს ღამე უკვე დაკავებულია.');
    assert.equal(out.alert.ok, false);
    assert.equal(out.alert.issue, `One extra night 15 Dec (new checkout 16 Dec), Superior Apartment: ${state}. The guest was told it is taken; if you blocked it for them, confirm with the guest.`);
  }
  assert.equal(extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, stay, data({}, 25 * 60), NOW).result.replyEnglish, CHECK_WITH_HOST.en, 'old price data');
  assert.equal(extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, { ...stay, guests: 7 }, data(), NOW).result.replyEnglish, CHECK_WITH_HOST.en);
  const unmatched = extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, { checkout: null }, {}, NOW);
  assert.equal(unmatched.result.needName, true, 'booking not matched: the name first');
});

test('one extra night: the guard puts the exact reply first, and what the guest asks counts as one night', () => {
  const out = extensionResult({ newCheckOut: '', extraNights: 1, guests: 0 }, stay, data(), NOW);
  assert.equal(enforceExtensionReply("Great news, that night is available for you, it costs 170 GEL.", out.result), out.result.replyEnglish);
  assert.ok(sentExtensionReply(out.result.replyEnglish, out.result));
  // 19 Dec: the new wording, paraphrased by the model, and a holding sentence in "we" form, are replaced too.
  for (const t of ['Sure, one night is 170 GEL.', 'You can leave the amount in the apartment.', 'Good news, that night should be free and it will cost 170 GEL.']) assert.equal(enforceExtensionReply(t, out.result), out.result.replyEnglish, t);
  for (const t of ['ერთი ღამის ფასი 170 ლარია.', 'შევამოწმებთ და მოგწერთ.']) assert.equal(enforceExtensionReply(t, out.result), out.result.replyGeorgian, t);
  assert.equal(enforceExtensionReply(`${out.result.replyEnglish}\n\nYes, you can leave your bags on your checkout day.`, out.result), `${out.result.replyEnglish}\n\nYes, you can leave your bags on your checkout day.`, 'another answer is kept');
  const { wantsOneNight } = require('./extension');
  for (const t of ['Can l pay now for next night n 3?', 'I want pay for next night.now', 'can we stay one more night?', 'we want to stay tomorrow too', 'შეიძლება კიდევ ერთი ღამით დავრჩეთ?', 'Можно ещё одну ночь?']) assert.ok(wantsOneNight(t), t);
  for (const t of ['we arrive tomorrow night', 'can we stay 2 more nights?', 'the night was noisy', 'what time is checkout tomorrow?']) assert.ok(!wantsOneNight(t), t);
});

// 15 Dec 2026 (owner): one extra night in a special period (that night's minimum stay above 2, e.g. New Year).
test('one extra night in a special period: free = "I\'ll check" and the owner decides, no price; taken = "already taken", no alert', () => {
  const input = { newCheckOut: '', extraNights: 1, guests: 0 };
  const free = extensionResult(input, stay, data({ '2027-12-15': { minNights: 5 } }), NOW);
  assert.equal(free.result.replyEnglish, "We'll check and get back to you.");
  assert.equal(free.result.replyGeorgian, 'შევამოწმებთ და მოგწერთ.');
  assert.doesNotMatch(free.result.replyEnglish + free.result.replyGeorgian + free.result.note, /GEL|ლარი|\d{3}/);
  assert.equal(free.alert.ok, false);
  assert.equal(free.alert.issue, 'One extra night 15 Dec (new checkout 16 Dec), Superior Apartment: free, special period (minimum stay 5 nights), decide yourself. The guest was told "We\'ll check and get back to you", no price.');
  assert.ok(extensionPush(free.alert, { guestName: 'Test Guest', roomCode: '6-4', phone: '' }).body.length <= 180);
  assert.equal(enforceExtensionReply('Let me see whether that night works and I will get back to you about it.', free.result), free.result.replyEnglish);
  assert.ok(sentExtensionReply(free.result.replyEnglish, free.result));
  for (const night of [{ minNights: 5, free: 0 }, { minNights: 5, closed: true }]) {
    const taken = extensionResult(input, stay, data({ '2027-12-15': night }), NOW);
    assert.equal(taken.result.replyEnglish, 'Sorry, that night is already taken.');
    assert.equal(taken.alert, null, 'no alert needed');
  }
  // outside special periods the one-night rule stays: minimum 2 = the cash price
  assert.match(extensionResult(input, stay, data({ '2027-12-15': { minNights: 2 } }), NOW).result.replyEnglish, /it will cost 170 GEL, cash only/);
});

// 16 Dec 2026 (owner): "we", never "the host"; after a deal the host made in this chat, no price or offer of our own.
test('check with the host is now "We\'ll check and get back to you."', () => {
  assert.deepEqual(CHECK_WITH_HOST, { en: "We'll check and get back to you.", ka: 'შევამოწმებთ და მოგწერთ.' });
});

test('a deal the host made in this chat: no price or offer, "We\'ll check", and an alert', () => {
  for (const input of [{ newCheckOut: '', extraNights: 1, guests: 0 }, { newCheckOut: '2027-12-18', extraNights: 0, guests: 0 }]) {
    const out = extensionResult(input, { ...stay, ownerDeal: true }, data(), NOW);
    assert.equal(out.result.replyEnglish, "We'll check and get back to you.");
    assert.equal(out.result.replyGeorgian, 'შევამოწმებთ და მოგწერთ.');
    assert.doesNotMatch(JSON.stringify(out.result), /GEL|ლარი|booking\.com/i);
    assert.equal(out.alert.ok, false);
    assert.match(out.alert.issue, /you already agreed a price or deal with this guest in this chat/);
    assert.ok(extensionPush(out.alert, { guestName: 'Test Guest', roomCode: '6-4', phone: '' }).body.length <= 180);
  }
});

// 21 Dec 2026 (owner): the CATEGORY decides the answer; the guest's own room only changes the owner's alert.
const oneNight = { newCheckOut: '', extraNights: 1, guests: 0 };
const threeNights = { newCheckOut: '2027-12-18', extraNights: 0, guests: 0 };
const booking = (roomCode, checkin, checkout, status = 'OK') => ({ roomCode, checkin, checkout, status });
const withBookings = (...others) => ({ ...data(), bookings: [...OWN_BOOKING, ...others] });

test("own room taken, category free: the guest still gets the yes, the owner is told which booking to move and where", () => {
  // 7-1 is taken later in the booking to move, so it can't take the whole of it; 6-2 only by a cancelled booking.
  const d = withBookings(booking('6-4', '2027-12-15', '2027-12-19'), booking('7-1', '2027-12-18', '2027-12-20'), booking('6-2', '2027-12-16', '2027-12-18', 'CANCELLED'), booking('0-1', '2027-12-15', '2027-12-18'));
  const move = 'Own room 6-4 has another booking from 15 Dec: move that booking to a free Superior apartment (free: 6-1, 6-2).';
  const one = extensionResult(oneNight, stay, d, NOW);
  assert.equal(one.result.replyEnglish, extensionResult(oneNight, stay, data(), NOW).result.replyEnglish, 'the cash price reply');
  assert.equal(one.result.available, true);
  assert.equal(one.alert.ok, true);
  assert.equal(one.alert.issue, `One extra night 15 Dec (new checkout 16 Dec), Superior Apartment, 170 GEL, cash left in the apartment, confirm with the guest. ${move}`);
  const more = extensionResult(threeNights, stay, d, NOW);
  assert.equal(more.result.replyEnglish, extensionResult(threeNights, stay, data(), NOW).result.replyEnglish, 'the Booking.com link');
  assert.ok(more.alert.issue.endsWith(`Guest was sent the link to book the extension. ${move}`));
  for (const out of [one, more]) {
    assert.doesNotMatch(JSON.stringify(out.result), /another booking|move that|6-4/, 'nothing about it for the guest');
    const push = extensionPush(out.alert, { guestName: 'Test Guest With A Rather Long Name Here', roomCode: '6-4', phone: '' });
    assert.ok(push.body.length <= 180);
    assert.ok(push.body.includes(move), 'the move is never cut off the push');
  }
});

test('2+ extra nights: a booking that starts in the middle of them counts, and every such booking is listed', () => {
  const d = withBookings(booking('6-4', '2027-12-16', '2027-12-17'), booking('6-4', '2027-12-17', '2027-12-20'));
  const { alert } = extensionResult(threeNights, stay, d, NOW);
  assert.match(alert.issue, /another booking from 16 Dec: .* Own room 6-4 has another booking from 17 Dec: /);
  assert.doesNotMatch(extensionResult(oneNight, stay, d, NOW).alert.issue, /Own room/, 'it starts on the new checkout day');
});

test('no other apartment of the category is free for the whole booking to move: the alert says so', () => {
  const d = withBookings(booking('6-4', '2027-12-15', '2027-12-19'), ...['6-1', '6-2', '7-1'].map((r) => booking(r, '2027-12-16', '2027-12-17')));
  const out = extensionResult(oneNight, stay, d, NOW);
  assert.equal(out.result.available, true);
  assert.match(out.alert.issue, /Own room 6-4 has another booking from 15 Dec, and no other Superior apartment is free for all of it \(15 Dec to 19 Dec\): decide yourself\.$/);
});

test("own room free: the alert says nothing more; own room not checked: still yes, and the owner is asked to look", () => {
  const same = extensionResult(oneNight, stay, data(), NOW).alert;
  for (const b of [booking('6-4', '2027-12-15', '2027-12-18', 'CL'), booking('6-4', '2027-12-16', '2027-12-18'), booking('6-4', '2027-12-09', '2027-12-12')]) {
    assert.deepEqual(extensionResult(oneNight, stay, withBookings(b), NOW).alert, same);
  }
  for (const bookings of [undefined, null, [], [booking('6-4', '2027-12-12', '2027-12-15', 'CANCELLED')]]) {
    for (const input of [oneNight, threeNights]) {
      const out = extensionResult(input, stay, { ...data(), bookings }, NOW);
      assert.equal(out.result.available, true);
      assert.match(out.alert.issue, /Own room 6-4 could not be checked: look for another booking there before you confirm\.$/);
    }
  }
});

test('category not free: the answer and the alert stay as before, whatever the own room says', () => {
  const taken = { '2027-12-15': { free: 0 } };
  for (const input of [oneNight, threeNights]) {
    const before = extensionResult(input, stay, data(taken), NOW);
    assert.equal(before.result.replyEnglish, input === oneNight ? 'Sorry, that night is already taken.' : CHECK_WITH_HOST.en);
    assert.deepEqual(extensionResult(input, stay, { ...data(taken), bookings: [...OWN_BOOKING, booking('6-4', '2027-12-15', '2027-12-18')] }, NOW), before);
  }
});

test('one extra night in a special period: still "We\'ll check", and the alert has the own room too', () => {
  const d = { ...data({ '2027-12-15': { minNights: 5 } }), bookings: [...OWN_BOOKING, booking('6-4', '2027-12-15', '2027-12-18')] };
  const out = extensionResult(oneNight, stay, d, NOW);
  assert.equal(out.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.match(out.alert.issue, /decide yourself\..* Own room 6-4 has another booking from 15 Dec: move that booking/);
});

test('runExtensionTool reads the bookings from the checkout on; a failed read never changes the answer', async () => {
  const load = async () => ({ ...data(), bookings: undefined });
  const asked = [];
  const ok = await runExtensionTool(oneNight, { stay, load, loadBookings: async (from) => { asked.push(from); return OWN_BOOKING; }, nowMs: NOW });
  assert.deepEqual(asked, ['2027-12-15']);
  assert.doesNotMatch(ok.alert.issue, /Own room/);
  const failed = await runExtensionTool(oneNight, { stay, load, loadBookings: async () => { throw new Error('boom'); }, nowMs: NOW });
  assert.match(failed.result.replyEnglish, /it will cost 170 GEL/);
  assert.match(failed.alert.issue, /Own room 6-4 could not be checked/);
});

// 21 Dec 2026 (owner): "fake fake" reservations are the owner's blocks: the room is not free, but there is no booking to move.
const block = (roomCode, checkin, checkout) => ({ ...booking(roomCode, checkin, checkout), guest: 'fake fake', firstName: 'fake', lastName: 'fake' });

test('own room blocked with "fake fake": still the yes, and the alert says block, never "move that booking"', () => {
  const d = withBookings(block('6-4', '2027-12-15', '2027-12-19'), booking('7-1', '2027-12-15', '2027-12-16'));
  for (const [input, free] of [[oneNight, '6-1, 6-2'], [threeNights, '6-1, 6-2']]) {
    const out = extensionResult(input, stay, d, NOW);
    assert.equal(out.result.available, true);
    assert.ok(out.alert.issue.endsWith(`Own room 6-4 is blocked by you ("fake fake") from 15 Dec to 19 Dec: remove the block or move this guest to a free Superior apartment (free: ${free}).`), out.alert.issue);
    assert.doesNotMatch(out.alert.issue + out.alert.pushBody, /move that booking|another booking/);
    assert.doesNotMatch(JSON.stringify(out.result), /block|fake/i);
  }
  const full = extensionResult(oneNight, stay, withBookings(block('6-4', '2027-12-15', '2027-12-19'), ...['6-1', '6-2', '7-1'].map((r) => booking(r, '2027-12-15', '2027-12-16'))), NOW);
  assert.match(full.alert.issue, /is blocked by you \("fake fake"\) from 15 Dec to 19 Dec: remove the block, no other Superior apartment is free\.$/);
});

test('a room blocked with "fake fake" is never offered as free for the booking to move', () => {
  const out = extensionResult(oneNight, stay, withBookings(booking('6-4', '2027-12-15', '2027-12-19'), block('6-1', '2027-12-18', '2027-12-19')), NOW);
  assert.match(out.alert.issue, /\(free: 6-2, 7-1\)\.$/);
});

test('a block that ends on the guest\'s checkout day is not the guest\'s own booking', () => {
  const out = extensionResult(oneNight, stay, { ...data(), bookings: [block('6-4', '2027-12-12', '2027-12-15')] }, NOW);
  assert.match(out.alert.issue, /Own room 6-4 could not be checked/);
});

test('one extra night: the offer itself is given for the automatic extension, only with the cash price', () => {
  assert.deepEqual(extensionResult(oneNight, stay, data(), NOW).offer, { checkout: '2027-12-15', newCheckout: '2027-12-16', price: 170, roomNote: '' });
  assert.equal(extensionResult(threeNights, stay, data(), NOW).offer, undefined);
  assert.equal(extensionResult(oneNight, stay, data({ '2027-12-15': { free: 0 } }), NOW).offer, undefined);
  assert.equal(extensionResult(oneNight, stay, data({ '2027-12-15': { minNights: 5 } }), NOW).offer, undefined);
});

// 29 Dec 2026 (owner): our data can be old, so the night is never promised.
test('one extra night: "should be free", never a promise; the reply survives the guards; old data gives no price', () => {
  const { guardReply } = require('./replyGuards');
  const out = extensionResult(oneNight, stay, data(), NOW);
  assert.doesNotMatch(out.result.replyEnglish, /that's possible|is free|available/);
  for (const [text, guestText] of [[out.result.replyEnglish, 'one more night?'], [out.result.replyGeorgian, 'კიდევ ერთი ღამე?']]) {
    assert.equal(guardReply({ text, escalate: false }, { guestText, sent: [], guest: [], lastOwnerMs: -Infinity, nowMs: NOW, afterReply: false }).plan.text, text);
  }
  const old = extensionResult(oneNight, stay, data({}, 25 * 60), NOW);
  assert.equal(old.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(old.offer, undefined);
  assert.doesNotMatch(JSON.stringify([old.result, old.alert]), /GEL|ლარი/);
  assert.equal(old.alert.ok, false);
  const taken = extensionResult(oneNight, stay, { ...data(), bookings: [...OWN_BOOKING, booking('6-4', '2027-12-15', '2027-12-19')] }, NOW);
  assert.match(taken.offer.roomNote, /^Own room 6-4 has another booking from 15 Dec/, 'kept for the alert when the guest agrees');
});

// 29 Dec 2026 (owner): only the one-night cash offer may use data up to 24 hours old, the owner confirms every extension.
test('one extra night: the offer uses data up to 24 hours old; a refusal, a special period and 2+ nights keep the 30 minutes', () => {
  for (const minutes of [45, 24 * 60]) {
    const out = extensionResult(oneNight, stay, data({}, minutes), NOW);
    assert.match(out.result.replyEnglish, /it will cost 170 GEL, cash only/, `${minutes} minutes`);
    assert.equal(out.offer.price, 170);
    assert.equal(out.staleMinutes, null, 'no "price data is out of date" alert for it');
  }
  const day = extensionResult(oneNight, stay, data({}, 24 * 60 + 1), NOW);
  assert.equal(day.result.replyEnglish, CHECK_WITH_HOST.en);
  assert.equal(day.staleMinutes, 1441);
  assert.doesNotMatch(JSON.stringify(day), /GEL|ლარი/);
  // Old data never refuses a guest: the night may be free again.
  for (const night of [{ free: 0 }, { closed: true }, { minNights: 5 }, { minNights: 5, free: 0 }]) {
    const out = extensionResult(oneNight, stay, data({ '2027-12-15': night }, 45), NOW);
    assert.equal(out.result.replyEnglish, CHECK_WITH_HOST.en, JSON.stringify(night));
    assert.equal(out.alert.ok, false);
    assert.equal(out.offer, undefined);
  }
  assert.equal(extensionResult(threeNights, stay, data({}, 45), NOW).result.replyEnglish, CHECK_WITH_HOST.en, '2 or more nights');
  const { rates } = data({}, 45);
  delete rates.MAXELA.updatedAt;
  assert.equal(extensionResult(oneNight, stay, { ...data(), rates }, NOW).result.replyEnglish, CHECK_WITH_HOST.en, 'no time on the data');
});
