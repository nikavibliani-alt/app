'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handlingGuard, ownerDealIn, dealGuard, HANDLING_CONTEXT_LINE, DEAL_CONTEXT_LINE, OWNER_HANDLING_MINUTES, DEAL_LOOKBACK_DAYS } = require('./ownerHandling');

// Invented chat, built like a real one (16 Dec): the host is talking to the guest about a price.
const OWNER = [
  'The thing is that 80 gel was for that particular night and payment with cash is only possible, if we want to extend the stay for more nights reservation should be made from booking',
  'Price is not always same and it always follows the availability',
  'The cleaner will come tomorrow at noon, please leave the apartment for an hour',
];

test('owner handling: 20 minutes, and only a reply fully covered by our facts goes out', () => {
  assert.equal(OWNER_HANDLING_MINUTES, 20);
  for (const text of [
    'The WiFi name is Example-Net and the password is example-pass-1.',
    'Check-in starts at 15:00.',
    'Your door code and step-by-step instructions are on your check-in page: app.example.com/checkin',
  ]) assert.deepEqual(handlingGuard({ text }, { ownerTexts: OWNER }), { allowed: true, reason: null }, text);
});

test('owner handling: no holding reply, price, extension, booking talk, host, virtual assistant or summary of the host', () => {
  const blocked = [
    ['Your booking is currently until checkout on 17 December. I\'ll check the payment and get back to you.', 'holding'],
    ['We\'ll check and get back to you.', 'holding'],
    ['That night was showing as available, but extra nights now have to be booked through Booking.com.', 'price or extension'],
    ['It\'s 119 GEL for the night.', 'price or extension'],
    ['ღამის ფასია 80 ლარი.', 'price or extension'],
    ['Of course, the host can help with that.', 'host'],
    ['I\'m a virtual assistant and I answer guests\' messages.', 'virtual assistant'],
    ['As we said, the cleaner will come tomorrow at noon.', 'repeats the host'],
  ];
  for (const [text, reason] of blocked) {
    const out = handlingGuard({ text }, { ownerTexts: OWNER });
    assert.equal(out.allowed, false, text);
    assert.equal(out.reason, reason, text);
  }
  assert.equal(handlingGuard({ text: 'Check-in starts at 15:00.', escalate: true }, { ownerTexts: OWNER }).reason, 'escalation');
  assert.equal(handlingGuard({ text: 'Check-in starts at 15:00.' }, { ownerTexts: OWNER, usedTool: true }).reason, 'price or extension');
  assert.equal(handlingGuard({ silent: true, text: '' }, { ownerTexts: OWNER }).reason, 'silent');
  assert.match(HANDLING_CONTEXT_LINE, /\[SILENT\]/);
  assert.match(HANDLING_CONTEXT_LINE, /never repeat or summarise/i);
});

test('a deal the host made in this chat: found in the host\'s own messages', () => {
  assert.equal(DEAL_LOOKBACK_DAYS, 14);
  for (const t of ['Okay so now you extended for one night, we will provide additonal one night with same price till 18th', '240 gel', 'ok, 80 lari per night', 'Special price for you: 150₾', 'კარგი, იგივე ფასად დაგიტოვებთ']) assert.ok(ownerDealIn([t]), t);
  for (const t of ['The cleaner comes at 12', 'Your code is on the check-in page', 'Yes', 'Welcome']) assert.ok(!ownerDealIn([t]), t);
  assert.ok(!ownerDealIn([]));
  assert.match(DEAL_CONTEXT_LINE, /We'll check and get back to you\. \[ESCALATE\]/);
});

test('after a deal, the bot quotes no price or extension offer of its own: "We\'ll check" and an alert', () => {
  const holding = { en: "We'll check and get back to you.", ka: 'შევამოწმებთ და მოგწერთ.' };
  for (const text of ["Good news, that night is available. It's 119 GEL for the night, paid in cash.", 'You can book the extra nights here: https://www.booking.com/hotel/ge/example.html']) {
    const out = dealGuard({ text }, { ownerDeal: true, lang: 'en' });
    assert.equal(out.text, holding.en, text);
    assert.equal(out.escalate, true);
  }
  assert.equal(dealGuard({ text: 'კარგი ამბავია, ეს ღამე თავისუფალია. ღამის ფასია 119 ლარი.' }, { ownerDeal: true, lang: 'ka' }).text, holding.ka);
  const plain = { text: 'Check-in starts at 15:00.' };
  assert.equal(dealGuard(plain, { ownerDeal: true, lang: 'en' }), plain);
  const price = { text: "It's 119 GEL for the night." };
  assert.equal(dealGuard(price, { ownerDeal: false, lang: 'en' }), price);
  assert.equal(dealGuard({ urgent: 'LOCKOUT', text: '' }, { ownerDeal: true, lang: 'en' }).urgent, 'LOCKOUT');
});

// Owner, 17 Dec: messages the guest sent while the host was handling the chat are
// never answered after the quiet time ends; only a NEW message after it gets a normal reply.
const { quietPlan, leftToHost, leftToHostLines } = require('./ownerHandling');
const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 16, 10, 2); // the host's message

test('quiet time: a batch that began in it is never answered normally after it ends', () => {
  const base = { latestOwnerMs: T0, muteMinutes: 20 };
  // Quiet time still running: quiet rules, ends at T0 + 20 min.
  assert.deepEqual(quietPlan({ ...base, decision: { action: 'defer', deferUntilMs: T0 + 20 * MIN }, nowMs: T0 + 5 * MIN, batchStartMs: T0 + 4 * MIN, lastMessageMs: T0 + 4 * MIN }), { quiet: true, endMs: T0 + 20 * MIN });
  // Written at 19:50, the worker runs after the quiet time ended: still the quiet rules.
  assert.deepEqual(quietPlan({ ...base, decision: { action: 'proceed' }, nowMs: T0 + 20.5 * MIN, batchStartMs: T0 + 19.8 * MIN, lastMessageMs: T0 + 19.8 * MIN }), { quiet: true, endMs: T0 + 20 * MIN });
  // Already checked in the quiet time and kept for the end of it: only the emergency flow does that.
  assert.deepEqual(quietPlan({ ...base, decision: { action: 'proceed' }, nowMs: T0 + 20.1 * MIN, batchStartMs: T0 + 4 * MIN, lastMessageMs: T0 + 4 * MIN, quietChecked: true }), { quiet: false });
  // The guest wrote again after the quiet time: only the new messages are answered.
  assert.deepEqual(quietPlan({ ...base, decision: { action: 'proceed' }, nowMs: T0 + 30 * MIN, batchStartMs: T0 + 4 * MIN, lastMessageMs: T0 + 29 * MIN, quietChecked: true }), { quiet: false, keepFromMs: T0 + 20 * MIN });
  // A message after the quiet time, or no host message at all: a normal reply.
  assert.deepEqual(quietPlan({ ...base, decision: { action: 'proceed' }, nowMs: T0 + 30 * MIN, batchStartMs: T0 + 29 * MIN, lastMessageMs: T0 + 29 * MIN }), { quiet: false });
  assert.deepEqual(quietPlan({ decision: { action: 'proceed' }, latestOwnerMs: NaN, muteMinutes: 20, nowMs: T0, batchStartMs: T0, lastMessageMs: T0 }), { quiet: false });
});

test('after the quiet time, the guest\'s messages from it are left to the host and the bot is told so', () => {
  const at = (m) => ({ toDate: () => new Date(T0 + m * MIN) });
  const newestFirst = [
    { role: 'user', content: 'what is the wifi password', timestamp: at(30) },
    { role: 'user', content: 'on 18th I have to pay 240?', timestamp: at(18) },
    { role: 'user', content: 'how much should I pay?', timestamp: at(2) },
    { role: 'owner', content: 'Okay so now you extended for one night', timestamp: at(0) },
    { role: 'user', content: 'can I stay one more night', timestamp: at(-10) },
    { role: 'assistant', content: 'We\'ll check and get back to you.', timestamp: at(-9) },
  ].sort((a, b) => b.timestamp.toDate() - a.timestamp.toDate());
  const opts = { muteMinutes: 20, nowMs: T0 + 31 * MIN, batchTexts: ['what is the wifi password'] };
  assert.deepEqual(leftToHost(newestFirst, opts), ['how much should I pay?', 'on 18th I have to pay 240?']);
  const [line] = leftToHostLines(newestFirst, opts);
  assert.match(line, /left to the host/);
  assert.match(line, /answer only the guest's newest message/i);
  assert.match(line, /how much should I pay\?/);
  assert.doesNotMatch(line, /wifi password/);
  // A bot reply after them answered them (a fact answer in the quiet time): nothing is listed.
  const answered = [{ role: 'assistant', content: 'Check-in starts at 15:00.', timestamp: at(19) }, ...newestFirst].sort((a, b) => b.timestamp.toDate() - a.timestamp.toDate());
  assert.deepEqual(leftToHostLines(answered, opts), []);
  // Older than a day: not listed.
  assert.deepEqual(leftToHost(newestFirst, { ...opts, nowMs: T0 + 25 * 60 * MIN }), []);
});

// Owner, 17 Dec: a "Hello?" chasing messages left to the host. The host has not
// written in the chat for 60 minutes: a push to the host only, nothing to the
// guest. Under 60 minutes: silence, as before.
const { heldNudgeAction, NUDGE_PUSH_AFTER_MINUTES } = require('./ownerHandling');

test('a "Hello?" chasing messages left to the host: a push after 60 minutes, else silence', () => {
  assert.equal(NUDGE_PUSH_AFTER_MINUTES, 60);
  const held = ['how much should I pay?'];
  const base = { held, lastOwnerMs: T0, nowMs: T0 + 61 * MIN };
  for (const guestText of ['Hello? Are you there?', 'hello??', '???', 'Any update?', 'Hi\nStill waiting']) {
    assert.equal(heldNudgeAction({ ...base, guestText }), 'push', guestText);
    assert.equal(heldNudgeAction({ ...base, guestText, nowMs: T0 + 59 * MIN }), 'silent', guestText);
  }
  assert.equal(heldNudgeAction({ ...base, guestText: 'Hello?', nowMs: T0 + 60 * MIN }), 'push');
  // A real new question, or nothing left to the host: the normal reply.
  assert.equal(heldNudgeAction({ ...base, guestText: 'What is the WiFi password?' }), null);
  assert.equal(heldNudgeAction({ ...base, guestText: 'Hello? What is the WiFi password?' }), null);
  assert.equal(heldNudgeAction({ ...base, held: [], guestText: 'Hello?' }), null);
});
