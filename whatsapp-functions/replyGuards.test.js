'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('./replyGuards');
const { parseAiReply, planWithLeakRetry } = require('./replyDelivery');
const { oneNightFallbackText } = require('./extension');

const MIN = 60 * 1000;
// Tbilisi is UTC+4: these are 12:00 and 03:00 in Tbilisi.
const NOON = Date.UTC(2026, 11, 13, 8, 0);
const NIGHT = Date.UTC(2026, 11, 13, 23, 0);
const OLD_HOLD = 'Let me check on that and get back to you shortly.';
const HOLD = "We'll check and get back to you.";
const plan = (raw) => parseAiReply(raw);
const guard = (raw, over = {}) => G.guardReply(typeof raw === 'string' ? plan(raw) : raw, { guestText: 'Can we get a broom', sent: [], lastOwnerMs: -Infinity, nowMs: NOON, hasVideo: false, ...over });

test('the broom chat: no "how can I help" when the guest said what they need, and no holding sentence after "Thanks"', () => {
  const first = guard(`Hi, how can I help you with the broom? ${OLD_HOLD} [ESCALATE]`);
  assert.equal(first.plan.text, HOLD);
  assert.equal(first.plan.escalate, true);
  const thanks = guard(`${HOLD} [ESCALATE]`, { guestText: '[image]\nThanks', sent: [{ text: HOLD, atMs: NOON - 2 * MIN }] });
  assert.deepEqual([thanks.plan.silent, thanks.plan.escalate, thanks.plan.text, thanks.plan.silentReason], [true, false, '', 'holding_after_thanks']);
  assert.equal(guard('How can I help?', { guestText: 'Hi' }).plan.text, 'How can I help?', 'a bare greeting keeps it');
});

test('a holding sentence the bot already sent for the open topic is not sent again', () => {
  const sent = [{ text: HOLD, atMs: NOON - 10 * MIN }];
  const guest = [{ text: 'Can I pay now for next night?', atMs: NOON - 11 * MIN }];
  const again = guard(`${OLD_HOLD} [ESCALATE]`, { guestText: 'I want pay for next night now', sent: [{ text: OLD_HOLD, atMs: NOON - 10 * MIN }], guest });
  assert.deepEqual([again.plan.silent, again.plan.escalate, again.plan.silentReason], [true, false, 'holding_repeat']);
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'hello??', sent, guest }).plan.silentReason, 'holding_repeat', 'a nudge is the same topic');
  const withMore = guard(`The WiFi password is on your check-in page.\n\n${HOLD} [ESCALATE]`, { guestText: 'and can I pay the next night by card?', sent, guest });
  assert.equal(withMore.plan.text, 'The WiFi password is on your check-in page.');
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'and the towels?', sent, guest, lastOwnerMs: NOON - 5 * MIN }).plan.text, HOLD, 'the host wrote since: a new topic');
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'and the towels?', sent: [{ text: HOLD, atMs: NOON - 4 * 60 * MIN }], guest }).plan.text, HOLD, 'more than 3 hours ago');
  const tv = 'Sorry for the inconvenience, let me check on this and get back to you shortly.';
  assert.equal(guard(`${tv} [ESCALATE]`, { guestText: 'the TV does not work', sent, guest }).plan.text, 'Sorry for the inconvenience, let me check on this and get back to you.', 'another problem gets its own sentence, without "shortly"');
});

test('a NEW question within the 3 hours is never silenced: the holding sentence and an alert', () => {
  const sent = [{ text: HOLD, atMs: NOON - 20 * MIN }];
  const guest = [{ text: 'How do we pay for our stay, can we pay by card?', atMs: NOON - 21 * MIN }];
  const fresh = guard(HOLD, { guestText: 'Also, could we get a late checkout on Sunday?', sent, guest });
  assert.deepEqual([fresh.plan.silent, fresh.plan.text, fresh.plan.escalate], [false, HOLD, true]);
  assert.ok(fresh.notes.some((n) => /a new question/.test(n)));
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'So can I pay by card or not? I have no cash', sent, guest }).plan.silent, true, 'the same question again');
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'Also, could we get a late checkout on Sunday?', sent }).plan.silent, false, 'no guest words known: never silenced');
});

test('the worried-guest reply always goes out, also a second time', () => {
  const worried = "Don't worry, we're already on it and will write to you.";
  assert.equal(G.isHolding(worried), false);
  const g = guard(worried, { guestText: "I'm worried, nobody answers", sent: [{ text: worried, atMs: NOON - 10 * MIN }, { text: HOLD, atMs: NOON - 30 * MIN }], guest: [{ text: "I'm worried", atMs: NOON - 11 * MIN }], nowMs: NIGHT });
  assert.deepEqual([g.plan.silent, g.plan.text], [false, worried]);
});

test('never two holding sentences in one reply', () => {
  const g = guard("I've let the host know. They'll message you shortly. [ESCALATE]", { guestText: 'no one came' });
  assert.equal(g.plan.text, "We'll check and get back to you.", '16 Dec: no host before the handover');
});

test('night (23:00 to 09:00): "during the day", never "shortly"; small supplies and urgent flows unchanged', () => {
  assert.ok(G.isNight(NIGHT) && !G.isNight(NOON) && G.isNight(Date.UTC(2026, 11, 13, 4, 59)) && !G.isNight(Date.UTC(2026, 11, 13, 5, 0)));
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'can I get an iron?', nowMs: NIGHT }).plan.text, "We'll get back to you during the day.");
  assert.equal(guard('Sorry for the inconvenience, let me check on this and get back to you shortly. [ESCALATE]', { guestText: 'TV broken', nowMs: NIGHT }).plan.text, "Sorry for the inconvenience. We'll get back to you during the day.");
  assert.equal(guard('შევამოწმებ და მალე მოგწერთ. [ESCALATE]', { guestText: 'ტელევიზორი არ მუშაობს', nowMs: NIGHT }).plan.text, 'დღის განმავლობაში მოგწერთ.');
  const supply = "Sure, we'll bring it as soon as our cleaner is available.";
  assert.equal(guard(`${supply} [ESCALATE]`, { nowMs: NIGHT }).plan.text, supply);
  assert.equal(guard('We will check with City Hall and keep you updated. [ESCALATE]', { guestText: 'no water', nowMs: NIGHT }).plan.text, 'We will check with City Hall and keep you updated.', 'no "shortly" in it');
  const urgent = plan('[URGENT:ISSUE]');
  assert.equal(guard(urgent, { nowMs: NIGHT }).plan, urgent);
});

test('a video with unclear words is never left unanswered', () => {
  const g = guard('[SILENT]', { guestText: '[video] We notice since we came', hasVideo: true });
  assert.deepEqual([g.plan.silent, g.plan.escalate, g.plan.text], [false, true, 'What did you notice? Please describe it in a message so we can help.']);
  assert.equal(guard('[SILENT]', { guestText: '[video] ეს შევნიშნეთ', hasVideo: true }).plan.text, 'რა შენიშნეთ? გთხოვთ, აღგვიწეროთ შეტყობინებით, რომ დაგეხმაროთ.');
  assert.equal(guard('[SILENT]', { guestText: '[video] thanks', hasVideo: true }).plan.silent, true);
  assert.equal(guard('[SILENT]', { guestText: 'ok', hasVideo: false }).plan.silent, true);
});

test('the reply language: English for Latin letters and other scripts, Georgian for Georgian', () => {
  const out = 'Hello, thank you for everything\n\nWe will be checking out of the apartment today. We are currently packing our suitcases';
  assert.equal(G.replyLanguageProblem('მადლობა, რომ შეგვატყობინეთ.', out), 'en', 'the chat of 13 Dec');
  assert.equal(G.replyLanguageProblem('Thank you for staying with us.', out), null);
  assert.equal(G.replyLanguageProblem('გმადლობთ, რომ ჩვენთან დარჩით.', 'Спасибо за всё, сегодня выезжаем'), 'en');
  assert.equal(G.replyLanguageProblem('Спасибо, хорошей дороги.', 'Спасибо за всё, сегодня выезжаем'), 'en');
  assert.equal(G.replyLanguageProblem('Thank you for staying with us.', 'დღეს გავდივართ, ვალაგებთ ჩანთებს'), 'ka');
  assert.equal(G.replyLanguageProblem('გმადლობთ. https://example.test/page', 'დღეს გავდივართ'), null);
  assert.equal(G.replyLanguageProblem('გამარჯობა, რით შემიძლია დაგეხმაროთ?', 'gamarjoba, rogor xar'), null, 'Georgian in Latin letters is left to the model');
  assert.equal(G.replyLanguageProblem('Sure.', '[image]'), null);
});

test('a reply in the wrong language is asked for once more, then blocked', async () => {
  const notes = [];
  const languageFor = (p) => G.replyLanguageProblem(p.text, 'we are packing, thank you for everything');
  const fixed = await planWithLeakRetry('მადლობა, რომ შეგვატყობინეთ.', parseAiReply, async (note) => { notes.push(note); return 'Thank you for staying with us. Have a safe trip, we hope to see you again.'; }, { languageFor, languageNote: G.languageRetryNote });
  assert.deepEqual([fixed.retried, fixed.language, fixed.plan.leak, fixed.firstLeak], [true, 'en', undefined, 'not in English']);
  assert.match(notes[0], /wrong language\. Write the whole message in English/);
  const still = await planWithLeakRetry('მადლობა.', parseAiReply, async () => 'კიდევ ქართულად.', { languageFor, languageNote: G.languageRetryNote });
  assert.equal(still.plan.leak, 'not in English');
  const fine = await planWithLeakRetry('Thanks, have a safe trip.', parseAiReply, async () => { throw new Error('not called'); }, { languageFor });
  assert.equal(fine.retried, false);
});

test('one extra night the model did not check is checked in code', async () => {
  const calls = [];
  const check = async (input) => { calls.push(input); return { replyEnglish: 'EN reply', replyGeorgian: 'KA reply' }; };
  assert.equal(await oneNightFallbackText(plan('Until which date would you like to stay?'), 'Can l pay now for next night?', 'en', check), 'EN reply');
  assert.deepEqual(calls, [{ newCheckOut: '', extraNights: 1, guests: 0 }]);
  assert.equal(await oneNightFallbackText(plan(`${HOLD} [ESCALATE]`), 'I want pay for next night', 'ka', check), 'KA reply');
  assert.equal(await oneNightFallbackText(plan('The parking is under Carrefour.'), 'one more night? and parking?', 'en', check), null, 'a real answer stays');
  assert.equal(await oneNightFallbackText(plan('Until which date would you like to stay?'), 'can we extend?', 'en', check), null, 'not one night');
  assert.equal(await oneNightFallbackText(plan('Until which date?'), 'one more night', 'en', async () => ({ needName: true, ask: { en: 'Name?', ka: 'სახელი?' } })), 'Name?');
});

test('the owner\'s holding sentence, never "shortly" or "soon"', () => {
  for (const old of [OLD_HOLD, 'Let me check this with the team and get back to you shortly.', 'Let me check on that and get back to you.', "I'll check on that and get back to you soon."]) assert.equal(G.plainHolding(old), HOLD, old);
  assert.equal(G.plainHolding('შევამოწმებ და მალე მოგწერთ.'), 'შევამოწმებთ და მოგწერთ.');
  assert.equal(G.plainHolding("Thank you, I've passed this on and our host will get back to you shortly."), "Thank you, I've passed this on and our host will get back to you.");
  assert.equal(G.plainHolding('ბოდიში, შევამოწმებ რაღაცას და მოგწერთ მალე.'), 'ბოდიში, შევამოწმებ რაღაცას და მოგწერთ.');
  assert.equal(G.plainHolding("Sure, we'll bring it as soon as our cleaner is available."), "Sure, we'll bring it as soon as our cleaner is available.", 'not a holding sentence');
  assert.equal(guard(`${OLD_HOLD} [ESCALATE]`, { guestText: 'is there an iron?' }).plan.text, HOLD);
  assert.equal(guard('შევამოწმებ და მალე მოგწერთ. [ESCALATE]', { guestText: 'უთო გაქვთ?' }).plan.text, 'შევამოწმებთ და მოგწერთ.');
});

test('"thanks", "ok", a thumbs up after a bot or host message: no reply; "sure" or "yes" can be an answer', () => {
  for (const t of ['Thanks', 'ok', '👍', 'Ok 👍', 'okey thank you', '[image]\nThanks', 'მადლობა', 'Спасибо']) {
    const g = guard('You are welcome, enjoy your stay.', { guestText: t, afterReply: true });
    assert.deepEqual([g.plan.silent, g.plan.text, g.plan.silentReason], [true, '', 'thanks_after_reply'], t);
  }
  for (const t of ['yes', 'sure', 'კი', 'ok, and the towels?', '2']) assert.equal(guard('Fine, noted.', { guestText: t, afterReply: true }).plan.silent, false, t);
  assert.equal(guard('Hi, how can I help?', { guestText: 'ok', afterReply: false }).plan.silent, false, 'no bot or host message before');
  assert.equal(guard(W_URGENT(), { guestText: 'ok', afterReply: true }).plan.urgent, 'LOCKOUT', 'an urgent flow is never silenced here');
});

test('never two fixed replies in one message: no greeting with a holding sentence, no holding sentence next to another fixed reply', () => {
  assert.equal(guard(`Hello! ${OLD_HOLD} [ESCALATE]`, { guestText: 'is there an iron?' }).plan.text, HOLD);
  assert.equal(guard(`Hi, ${OLD_HOLD.charAt(0).toLowerCase()}${OLD_HOLD.slice(1)} [ESCALATE]`, { guestText: 'is there an iron?' }).plan.text, HOLD);
  const supply = "Sure, we'll bring it as soon as our cleaner is available.";
  assert.equal(guard(`${supply} ${OLD_HOLD} [ESCALATE]`).plan.text, supply);
  assert.equal(guard(`Hello\n\nThe parking is under Carrefour.`, { guestText: 'parking?' }).plan.text, 'The parking is under Carrefour.');
});

test('night: the holding sentence becomes "during the day"', () => {
  assert.equal(guard(`${HOLD} [ESCALATE]`, { guestText: 'is there an iron?', nowMs: NIGHT }).plan.text, "We'll get back to you during the day.");
  assert.equal(guard('Sure, I\'ll check when our team can bring them and let you know the time. [ESCALATE]', { guestText: 'fresh towels please', nowMs: NIGHT }).plan.text, "Sure, I'll check when our team can bring them and let you know the time.");
});

function W_URGENT() { return parseAiReply('[URGENT:LOCKOUT] [STEP:REFRESH]'); }

// 15 Dec 2026 (owner): we serve no breakfast or food; every food question gets the line, also next to "nothing free".
test('food: a breakfast question the reply left out gets the fixed line, in the reply\'s language', () => {
  const { guardReply: g } = require('./replyGuards');
  const ctx = (guestText) => ({ guestText, sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  const plan = { text: 'Unfortunately nothing is free for those dates. Would you like me to check other dates?' };
  const out = g(plan, ctx('2 Adults and Kid 16 Years. No Kitchen. But would need breakfast'));
  assert.equal(out.plan.text, `${plan.text}\n\nWe don't serve breakfast or any meals, but there are cafés and shops nearby.`);
  assert.ok(!out.plan.escalate);
  assert.ok(out.notes.includes('food question answered'));
  const ka = g({ text: 'სამწუხაროდ, ამ თარიღებზე თავისუფალი ნომერი არ გვაქვს.' }, ctx('საუზმე შედის?'));
  assert.match(ka.plan.text, /\n\nსაუზმეს და კვებას არ გთავაზობთ, თუმცა ახლოს არის კაფეები და მაღაზიები\.$/);
  // already answered, or no food question: unchanged
  const answered = { text: "We don't serve breakfast or any meals, but there are cafés and shops nearby." };
  assert.equal(g(answered, ctx('is breakfast included?')).plan, answered);
  assert.equal(g(plan, ctx('do you have parking?')).plan, plan);
  assert.equal(g({ silent: true, text: '' }, ctx('breakfast?')).plan.silent, true);
});

test('food: "my booking includes breakfast": the booking line and a normal alert, never blaming the guest', () => {
  const { guardReply: g } = require('./replyGuards');
  const out = g({ text: 'Thank you for your message.' }, { guestText: 'My booking includes breakfast, what time is it served?', sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  assert.match(out.plan.text, /We don't serve breakfast or meals\. If your booking shows breakfast, it may have been listed that way by another website or a travel agency, please check with them\.$/);
  assert.equal(out.plan.escalate, true);
  const ka = g({ text: 'გმადლობთ.' }, { guestText: 'ჩემს ჯავშანში საუზმე შედის', sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  assert.match(ka.plan.text, /საუზმეს და კვებას არ გთავაზობთ\. თუ თქვენს ჯავშანში საუზმე მითითებულია, შესაძლოა ის სხვა ვებგვერდმა ან ტურისტულმა სააგენტომ მიუთითა, გთხოვთ, მათთან გადაამოწმოთ\.$/);
  assert.doesNotMatch(ka.plan.text, /!/);
});

test('food: a booking mentioned next to a separate breakfast question gets the plain line, no alert', () => {
  const { guardReply: g } = require('./replyGuards');
  const out = g({ text: 'Sure, I can check that.' }, { guestText: 'Can I change the booking dates? Also, do you serve breakfast?', sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  assert.match(out.plan.text, /cafés and shops nearby\.$/);
  assert.ok(!out.plan.escalate);
});

// 16 Dec 2026 (owner): before the handover the bot speaks as "we"; "host" only in the handover and the who-are-you answer.
test('host: a sentence about the host is never sent; passing on becomes "We\'ll check and get back to you."', () => {
  const { guardReply: g, HOLDING_LINE: H } = require('./replyGuards');
  assert.deepEqual(H, { en: "We'll check and get back to you.", ka: 'შევამოწმებთ და მოგწერთ.' });
  const ctx = (guestText) => ({ guestText, sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  const cases = [
    ["I can't make calls from here, but I've passed on your request to stay until Saturday to the host. They'll write to you here.", H.en],
    ['That night was showing as available, but the host says extra nights now have to be booked through Booking.com. I\'ve passed your question on to the host too.', H.en],
    ["Of course, I've passed on your request to the host as a special case. They'll write to you here.", H.en],
    ['Sure. The host will bring it tomorrow. Check-in starts at 15:00.', 'Sure. Check-in starts at 15:00.'],
  ];
  for (const [text, want] of cases) {
    const out = g({ text }, ctx('can I stay until Saturday?'));
    assert.equal(out.plan.text, want, text);
    assert.ok(out.notes.includes('host mention removed'), text);
  }
  assert.equal(g({ text: 'ესეც მასპინძელს გადავეცი.' }, ctx('კიდევ ერთი რამ')).plan.text, H.ka);
  // "hosting" in the Georgian thank-you is not the host
  const thanks = { text: 'დიდი მადლობა თქვენ, სასიამოვნო იყო თქვენი მასპინძლობა.' };
  assert.equal(g(thanks, ctx('მადლობა ყველაფრისთვის, ძალიან კარგი იყო')).plan, thanks);
  // the who-are-you answer keeps the host, when the guest asked
  const who = { text: "I'm a virtual assistant and I answer guests' messages. The host will write to you here.", escalate: true };
  assert.doesNotMatch(g(who, ctx('are you a bot?')).notes.join(';'), /host mention removed/);
});

test('virtual assistant: only when the guest asks who they are talking to; a thank-you gets a warm answer', () => {
  const { guardReply: g } = require('./replyGuards');
  const ctx = (guestText) => ({ guestText, sent: [], guest: [], nowMs: Date.parse('2027-03-01T10:00:00Z') });
  const face = g({ text: "Thank you, that's kind of you. I'm a virtual assistant and I answer guests' messages. Have a lovely stay." }, ctx('I was just asking to see you and thank you face to face\nI hope we will enjoy our stay'));
  assert.equal(face.plan.text, "Thank you, that's kind of you. Have a lovely stay.");
  assert.ok(face.notes.includes('virtual assistant removed (not asked)'));
  const only = g({ text: "I'm a virtual assistant and I answer guests' messages. The host will write to you here.", escalate: true }, ctx('Thank you so much, see you soon'));
  assert.equal(only.plan.text, "Thank you, that's very kind. Have a lovely stay.");
  assert.equal(only.plan.escalate, false);
  const hi = g({ text: "I'm a virtual assistant and I answer guests' messages." }, ctx('Hi Nick, how are you?'));
  assert.equal(hi.plan.text, 'Hi, how can we help?');
  for (const asked of ['are you a bot?', 'who are you?', 'are you the host?', 'is this a real person?', 'ვინ ხართ?']) {
    const text = "I'm a virtual assistant and I answer guests' messages. The host will write to you here.";
    assert.match(g({ text }, ctx(asked)).plan.text, /^I'm a virtual assistant and I answer guests' messages\./, asked);
  }
  const ka = g({ text: 'გმადლობთ. ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ.' }, ctx('დიდი მადლობა'));
  assert.equal(ka.plan.text, 'გმადლობთ.');
});
