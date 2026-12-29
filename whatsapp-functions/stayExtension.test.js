'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AGREED_TEXT, agreementIn, ownerHandles, confirmationText, eligibility, isOfferText, extendMode, onlyThanks } = require('./stayExtension');
const { oneNightReply } = require('./extension');

test('agreementIn: a clear yes and nothing else', () => {
  for (const t of ['Yes', 'yes please', 'Yes, please!', 'Yes, we agree. Thank you', 'Sure, thanks', 'Deal', "Perfect, we'll take it", 'Yes ok', 'yes 👍', 'დიახ', 'კი, გვაწყობს', 'დიახ, მადლობა', 'თანახმა ვართ', 'Да, спасибо', 'Согласны']) assert.equal(agreementIn(t), 'yes', t);
  for (const t of ['ok', 'Okay thanks', '👍', 'კარგი', 'Yes, but can I pay by card?', 'Yes for 2 nights', 'yes?', 'Yes, what time is checkout', 'хорошо']) assert.equal(agreementIn(t), 'unsure', t);
  for (const t of ['Thank you', 'No thanks', 'no', "We'll think about it", 'How much?', 'what is the wifi password', 'არა', '', 'We found another place, yes']) assert.equal(agreementIn(t), null, t);
});

test('onlyThanks: words that change nothing while the extension is running', () => {
  for (const t of ['Thank you', 'ok thanks', 'yes', 'მადლობა', '🙏']) assert.equal(onlyThanks(t), true, t);
  for (const t of ['Actually no', 'cancel it', 'what time is checkout?']) assert.equal(onlyThanks(t), false, t);
});

test('isOfferText: the one-night cash offer, in both languages', () => {
  assert.ok(isOfferText(oneNightReply(170, 'en')));
  assert.ok(isOfferText(`${oneNightReply(170, 'ka')}`));
  assert.ok(!isOfferText("We'll check and get back to you."));
});

test('confirmationText: the owner\'s wording', () => {
  assert.equal(confirmationText({ newCheckout: '2027-01-16', price: 170 }, 'en'), 'Your stay is extended until 16 January, checkout is at 12:00. Please leave 170 GEL in cash in the apartment on your checkout day.');
  assert.equal(confirmationText({ newCheckout: '2027-01-16', price: 170 }, 'ka'), 'თქვენი ჯავშანი გახანგრძლივდა 16 იანვრამდე. გთხოვთ თანხა დატოვოთ ბინაში გასვლის დღეს');
  assert.match(confirmationText({ newCheckout: '2027-08-01', price: 1 }, 'ka'), /1 აგვისტომდე/);
});

const res = { reservationNumber: '009000001', roomCode: '6-4', minihotelRoom: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', status: 'OK2', syncSource: 'minihotel_api', source: 'booking' };
const facts = (over = {}) => ({ form: { aptId: '6-4' }, reservation: res, sameNumber: [res], bookings: [res], checkout: '2027-12-15', newCheckout: '2027-12-16', ownerWrote: false, nowMs: Date.parse('2027-12-14T10:00:00Z'), ...over });

test('eligibility: every case the owner wants to handle', () => {
  assert.deepEqual(eligibility(facts()), { ok: true });
  const why = (over) => eligibility(facts(over)).reason;
  assert.equal(why({ form: null }), 'no_form');
  assert.equal(why({ reservation: null }), 'no_form');
  assert.equal(why({ reservation: { ...res, syncSource: 'airbnb_ical' } }), 'not_minihotel');
  assert.equal(why({ reservation: { ...res, source: 'Airbnb' } }), 'airbnb');
  assert.equal(why({ reservation: { ...res, manualRoom: true } }), 'pinned_room');
  assert.equal(why({ sameNumber: [res, { ...res, roomCode: '6-1' }] }), 'several_rooms');
  assert.equal(why({ form: { relatedReservationIds: ['a', 'b'] } }), 'several_rooms');
  assert.equal(why({ form: { relatedReservationIds: ['009000002_001'] } }), 'several_rooms', 'one other booking in the group is enough');
  assert.deepEqual(eligibility(facts({ form: { relatedReservationIds: ['009000001_001', '009000001'] } })), { ok: true }, 'the same booking listed again');
  assert.equal(why({ form: { guestConfirmedCheckout: true } }), 'checked_out');
  assert.equal(why({ ownerWrote: true }), 'owner_wrote');
  assert.equal(why({ checkout: '2027-12-17' }), 'booking_changed');
  assert.equal(why({ reservation: { ...res, status: 'CANCELLED' } }), 'booking_changed');
  assert.equal(why({ bookings: [res, { ...res, reservationNumber: '2', checkin: '2027-12-15', checkout: '2027-12-18' }] }), 'own_room_taken');
  assert.equal(why({ bookings: [res, { ...res, reservationNumber: '2', guest: 'fake fake', checkin: '2027-12-15', checkout: '2027-12-18' }] }), 'own_room_taken');
  assert.equal(why({ bookings: null }), 'own_room_unknown');
  assert.equal(why({ nowMs: Date.parse('2027-12-15T08:00:00Z') }), 'too_late', '12:00 in Tbilisi on the checkout day');
});

test('extendMode: off unless the owner switched it on', () => {
  assert.equal(extendMode({}), 'off');
  assert.equal(extendMode({ autoExtendMode: 'approve' }, true), 'approve');
  assert.equal(extendMode({ autoExtendMode: 'auto' }, true), 'auto');
  assert.equal(extendMode({ autoExtendMode: 'yes' }), 'off');
  assert.equal(extendMode(null), 'off');
});

// 21 Dec 2026 (owner): only a message of mine from the last 2 hours, or one about the extension, price or dates during the stay, leaves it to me.
test('ownerHandles: the last 2 hours, or the extension, the price or the dates at any time in the stay', () => {
  const NOW = Date.parse('2027-12-14T10:00:00Z');
  const said = (content, hoursAgo) => ownerHandles([{ role: 'user', content: 'price?', timestamp: new Date(NOW) }, { role: 'owner', content, timestamp: new Date(NOW - hoursAgo * 3600000) }], NOW);
  assert.equal(said('Hello, welcome!', 1.9), true, 'anything in the last 2 hours');
  for (const t of ['Hello, welcome!', 'Enjoy your stay', 'The wifi is on the page', 'The cleaner comes at 3 pm', 'Take the elevator to floor 6', 'გამარჯობა, კეთილი იყოს თქვენი მობრძანება', '[image]', 'Добро пожаловать', 'Good night!', 'I will bring extra towels', 'ღამე მშვიდობისა', 'ეს მარტივია', 'Спокойной ночи', 'We come at 10.30']) assert.equal(said(t, 3), false, t);
  for (const t of ['It is 170 GEL', 'You can pay in cash', 'I can extend it for you', 'One more night is possible', 'You can stay until Friday', 'Which dates do you need?', 'Your checkout is on 15 December', 'until 16.12', 'I will give you a discount',
    '170gel', '170₾', 'It is fine for the night', 'ფასი იქნება 170', '5 მარტამდე', 'კიდევ ერთი ღამე შეგიძლიათ', '16 დეკემბრამდე', 'რა თარიღში გნებავთ', 'ნაღდი ფულით', 'Цена 170', 'продлить можно', 'ещё одна ночь', '[audio]']) assert.equal(said(t, 30), true, t);
  assert.equal(ownerHandles([], NOW), false);
  assert.equal(ownerHandles([{ role: 'assistant', content: 'One night is 170 GEL', timestamp: new Date(NOW) }], NOW), false, 'the bot itself is not the owner');
});

// 29 Dec 2026 (owner): MiniHotel's sign-in check blocks the bot, so the owner extends by hand.
test('manual mode: the modes that change MiniHotel are not available for now', () => {
  assert.equal(extendMode({ autoExtendMode: 'manual' }), 'manual');
  assert.equal(extendMode({ autoExtendMode: 'auto' }), 'manual');
  assert.equal(extendMode({ autoExtendMode: 'approve' }), 'manual');
  assert.equal(extendMode({ autoExtendMode: 'off' }), 'off');
  assert.equal(AGREED_TEXT.en, "We'll confirm the extension as soon as we check the system.");
  assert.equal(AGREED_TEXT.ka, 'გახანგრძლივებას დაგიდასტურებთ, როგორც კი სისტემაში გადავამოწმებთ.');
});

test('agreementIn, manual mode: a plain "ok" counts, a question or a condition does not', () => {
  for (const t of ['ok', 'Okay thanks', '👍', 'კარგი', 'yes', 'დიახ']) assert.equal(agreementIn(t, { weakIsYes: true }), 'yes', t);
  for (const t of ['ok, can I pay by card?', 'yes but for 2 nights', 'ok?']) assert.equal(agreementIn(t, { weakIsYes: true }), 'unsure', t);
  for (const t of ['thank you', 'no', 'ok no', "we'll think about it"]) assert.notEqual(agreementIn(t, { weakIsYes: true }), 'yes', t);
});
