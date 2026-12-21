'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { agreementIn, confirmationText, eligibility, isOfferText, extendMode, onlyThanks } = require('./stayExtension');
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
  assert.equal(extendMode({ autoExtendMode: 'approve' }), 'approve');
  assert.equal(extendMode({ autoExtendMode: 'auto' }), 'auto');
  assert.equal(extendMode({ autoExtendMode: 'yes' }), 'off');
  assert.equal(extendMode(null), 'off');
});
