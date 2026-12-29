'use strict';

// The availability conversation (owner, 29 Dec 2026): dates first and alone, then
// the answer the data allows, at most one question message. Invented rates.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runAvailabilityTool, enforceQuoteReply, onlyDatesQuestion, ASK_DATES } = require('./availability');

const NOW = Date.parse('2027-01-20T08:00:00Z');
const DEALS = { mobile_pct: 10, genius_pct: 10, last_minute: { pct: 16, max_days_before: 1 }, types: {
  ROOMS: { label: 'Triple Room with Private Bathroom', listing_deal_pct: 5, extra_guest_fee_gel: 1, quote: true, max_guests: 4 },
  MAXELA: { label: 'Superior Apartment', listing_deal_pct: 5, extra_guest_fee_gel: 1, quote: true, max_guests: 6 },
  BIG_APT: { label: 'Three-Bedroom Deluxe Apartment', listing_deal_pct: 5, extra_guest_fee_gel: 0, quote: true, max_guests: 11 } } };
/** The nights 1 to 28 February for each category: { free, minNights, closed... } per category. */
function data({ ROOMS = {}, MAXELA = {}, BIG_APT = {}, ageMin = 5, deals = DEALS } = {}) {
  const make = (over) => ({ updatedAt: new Date(NOW - ageMin * 60000).toISOString(), nights: Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`2027-02-${String(i + 1).padStart(2, '0')}`, { free: 2, rateGel: 120, minNights: 2, ...over }])) });
  return { deals, rates: { ROOMS: make(ROOMS), MAXELA: make(MAXELA), BIG_APT: make(BIG_APT) } };
}
const NONE = { free: 0 };
const run = async (input, d = data(), { said = [], bot = [], only = null } = {}) => (await runAvailabilityTool({ checkIn: '2027-02-10', checkOut: '2027-02-12', ...input }, { load: async () => d, nowMs: NOW, guestTexts: only || ['10-12 February', ...said], assistantTexts: bot })).result;
const TRIPLE = 'Triple Room with Private Bathroom';

test('both kinds free: one question, only for what the guest did not say', async () => {
  const both = await run({});
  assert.equal(both.replyEnglish, 'How many guests will you be, and would you like an apartment with a kitchen or without?');
  assert.equal(both.replyGeorgian, 'რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?');
  assert.equal((await run({ adults: 3 })).replyEnglish, 'Would you like an apartment with a kitchen or without?');
  assert.doesNotMatch(JSON.stringify(both), /GEL|Superior|Triple/, 'no price and no unit in the question');
});

test('the guest already said it: no question at all', async () => {
  const none = await run({ adults: 3, kitchen: 'without', kitchenWords: 'no kitchen' }, data(), { said: ['10-12 Feb, 3 people, no kitchen'] });
  assert.match(none.replyEnglish, /^Triple Room with Private Bathroom \(1 double bed, 1 single bed, 1 sofa bed, up to 4 guests\), 2 nights\nOn Booking\.com: about \d+–\d+ GEL/);
  // The kitchen choice alone is enough: the number of guests hardly changes the price.
  for (const [kitchen, words, units] of [['without', 'no kitchen', [TRIPLE]], ['with', 'with kitchen', ['Superior Apartment', 'Three-Bedroom Deluxe Apartment']]]) {
    const r = await run({ kitchen, kitchenWords: words }, data(), { said: [words] });
    assert.doesNotMatch(r.replyEnglish, /\?/, kitchen);
    assert.deepEqual(r.options.filter((o) => o.available).map((o) => o.label), units);
  }
  const any = await run({ adults: 2, kitchen: 'any', kitchenWords: "doesn't matter" }, data(), { said: ["doesn't matter"] });
  assert.match(any.replyEnglish, /no kitchen, 1 double bed/);
  assert.match(any.replyEnglish, /with a kitchen, 2 double beds/);
});

test('only one question message: a half answer gets the prices, with the kitchen named', async () => {
  const bot = ['How many guests will you be, and would you like an apartment with a kitchen or without?'];
  for (const input of [{ adults: 2 }, {}]) {
    const r = await run(input, data(), { bot });
    assert.doesNotMatch(r.replyEnglish, /\?/);
    assert.match(r.replyEnglish, /Triple Room.*no kitchen[\s\S]*Superior Apartment.*with a kitchen/);
  }
  assert.doesNotMatch((await run({ adults: 2 }, data(), { bot: ['რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?'] })).replyGeorgian, /\?/);
});

test('only one category free: said and described, with the price, no kitchen question', async () => {
  const d = data({ MAXELA: NONE, BIG_APT: NONE });
  const r = await run({}, d);
  assert.match(r.replyEnglish, /^For those dates only the Triple Room with Private Bathroom is available: no kitchen, 1 double bed, 1 single bed, 1 sofa bed, up to 4 guests\.\n\nOn Booking\.com: about \d+–\d+ GEL for 2 nights \(the lower price is for Booking members, in the app\)$/);
  assert.match(r.replyGeorgian, /^ამ თარიღებზე თავისუფალია მხოლოდ Triple Room with Private Bathroom: სამზარეულოს გარეშე, 1 ორადგილიანი საწოლი, 1 ერთადგილიანი საწოლი, 1 გასაშლელი დივანი, 4 სტუმრამდე\.\n\nBooking\.com-ზე: დაახლოებით \d+–\d+ ლარი, 2 ღამე/);
  // Also when the guest wanted a kitchen: the sentence says there is none.
  assert.equal((await run({ adults: 2, kitchen: 'with', kitchenWords: 'with kitchen' }, d, { said: ['with kitchen'] })).replyEnglish, r.replyEnglish);
  assert.match((await run({}, data({ ROOMS: NONE, BIG_APT: NONE }))).replyEnglish, /only the Superior Apartment is available: with a kitchen, 2 double beds/);
  assert.equal(r.options.find((o) => o.available).bookingLink.includes('checkin=2027-02-10&checkout=2027-02-12'), true, 'the link is ready when they want to book');
});

test('the number of guests is asked only when it really changes the price', async () => {
  const dear = { ...DEALS, types: { ...DEALS.types, ROOMS: { ...DEALS.types.ROOMS, extra_guest_fee_gel: 25 } } };
  const d = data({ MAXELA: NONE, BIG_APT: NONE, deals: dear });
  const r = await run({}, d);
  assert.match(r.replyEnglish, /only the Triple Room .* up to 4 guests\. How many guests will you be\?$/);
  assert.doesNotMatch(r.replyEnglish, /GEL/);
  assert.match((await run({ adults: 3 }, d)).replyEnglish, /GEL/);
  assert.match((await run({}, d, { bot: ['How many guests will you be?'] })).replyEnglish, /GEL/, 'asked once, not again');
});

test('several categories of the same kind free: no kitchen question', async () => {
  const r = await run({}, data({ ROOMS: NONE }));
  assert.doesNotMatch(r.replyEnglish, /\?/);
  assert.match(r.replyEnglish, /Superior Apartment[\s\S]*Three-Bedroom Deluxe Apartment/);
});

test('something free but the stay is too short: the minimum stay, nothing offered; also when the data is a few hours old', async () => {
  const five = { minNights: 5 };
  const all = { ROOMS: five, MAXELA: five, BIG_APT: five };
  for (const d of [data(all), data({ ...all, MAXELA: { ...five, ...NONE }, BIG_APT: { ...five, ...NONE } }), data({ ...all, ageMin: 800 })]) {
    const r = await run({}, d);
    assert.equal(r.replyEnglish, 'For those dates the minimum stay is 5 nights.');
    assert.equal(r.replyGeorgian, 'ამ თარიღებზე დაჯავშნა მინიმუმ 5 ღამითაა შესაძლებელი.');
  }
  assert.equal((await run({ checkOut: '2027-02-11' })).replyEnglish, 'For those dates the minimum stay is 2 nights.');
  assert.match((await run({ checkOut: '2027-02-15' }, data({ ROOMS: five, MAXELA: NONE, BIG_APT: NONE }))).replyEnglish, /only the Triple Room/, '5 nights are fine');
  assert.match((await run({}, data({ ROOMS: five, MAXELA: five }))).replyEnglish, /only the Three-Bedroom Deluxe Apartment/, 'one category allows it');
});

test('nothing free: fully booked, also when the stay is too short, without a word on the minimum; other dates offered once', async () => {
  const none = { ROOMS: NONE, MAXELA: NONE, BIG_APT: NONE };
  const short = { ROOMS: { ...NONE, minNights: 5 }, MAXELA: { ...NONE, minNights: 5 }, BIG_APT: { ...NONE, minNights: 5 } };
  for (const d of [data(none), data(short), data({ ...short, ageMin: 800 })]) {
    const first = await run({}, d);
    assert.equal(first.replyEnglish, "Unfortunately we're fully booked for those dates. Would you like us to check other dates?");
    assert.equal(first.replyGeorgian, 'სამწუხაროდ, ამ თარიღებზე ყველა ნომერი დაკავებულია. გსურთ, სხვა თარიღები შევამოწმოთ?');
    assert.doesNotMatch(JSON.stringify(first), /minimum|minNights|მინიმ/i);
  }
  for (const said of ["Unfortunately we're fully booked for those dates. Would you like us to check other dates?", 'Unfortunately nothing is free for those dates. Would you like me to check other dates?', 'სამწუხაროდ, ამ თარიღებზე ყველა ნომერი დაკავებულია. გსურთ, სხვა თარიღები შევამოწმოთ?']) {
    const again = await run({}, data(none), { bot: [said] });
    assert.equal(again.replyEnglish, "Unfortunately we're fully booked for those dates.");
    assert.equal(again.replyGeorgian, 'სამწუხაროდ, ამ თარიღებზე ყველა ნომერი დაკავებულია.');
  }
  const closed = await run({}, data({ ROOMS: { closedArrival: true }, MAXELA: NONE, BIG_APT: NONE }));
  assert.equal(closed.replyEnglish, "Sorry, those dates aren't possible. Would you like us to check other dates?");
});

test('the wanted kind is not free or too small: what there is, no question', async () => {
  const said = ['no kitchen'];
  const wants = { kitchen: 'without', kitchenWords: 'no kitchen' };
  assert.match((await run({ adults: 2, ...wants }, data({ ROOMS: NONE }), { said })).replyEnglish, /^Nothing without a kitchen is free for those dates, but we have:\n\nSuperior Apartment \(with a kitchen/);
  assert.match((await run({ adults: 5, ...wants }, data(), { said })).replyEnglish, /^For 5 guests we only have apartments with a kitchen:\n\nSuperior Apartment/);
  assert.equal((await run({ adults: 12 })).replyEnglish, 'Unfortunately none of our units fits 12 guests, the largest takes up to 11.');
  const five = await run({ adults: 5 });
  assert.doesNotMatch(five.replyEnglish, /\?|Triple/, 'the room without a kitchen is too small: no kitchen question');
});

test('old price data: never a question, the Booking.com link with the dates', async () => {
  const d = data({ ageMin: 800 });
  const r = await run({}, d);
  assert.equal(r.stale, true);
  assert.match(r.replyEnglish, /^You can see which of our apartments are free for those dates, with the current prices, on Booking\.com here: https:\/\/www\.booking\.com\/hotel\/ge\/maxela-apartments\.html\?checkin=2027-02-10&checkout=2027-02-12&group_adults=2&no_rooms=1$/);
  assert.doesNotMatch(r.replyEnglish + r.replyGeorgian, /GEL|ლარი/);
  assert.match((await run({ adults: 3, kitchen: 'without', kitchenWords: 'no kitchen' }, d, { said: ['no kitchen'] })).replyEnglish, /^Triple Room .* fits your stay\./);
});

test('enforceQuoteReply: a question or an answer of the tool always replaces the model\'s own, other answers stay', async () => {
  const ask = await run({ adults: 3 });
  assert.equal(enforceQuoteReply('Sure! How many guests, and would you like a kitchen or without?\n\nYes, there is parking nearby.', ask), `${ask.replyEnglish}\n\nYes, there is parking nearby.`);
  const one = await run({}, data({ MAXELA: NONE, BIG_APT: NONE }));
  assert.equal(enforceQuoteReply('The Triple Room with Private Bathroom is free. How many guests will you be?', one), one.replyEnglish);
  assert.equal(enforceQuoteReply('ამ თარიღებზე გვაქვს Triple Room with Private Bathroom.', one), one.replyGeorgian);
  const link = 'You can book it on Booking.com here: https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=x Please choose "Triple Room with Private Bathroom" there.';
  assert.equal(enforceQuoteReply(link, one), link, 'a guest who wants to book gets the link reply');
});

test('no dates yet: only the dates are asked, whatever the model added', () => {
  assert.equal(ASK_DATES.en, 'Which exact dates would you like, check-in and checkout?');
  for (const t of ['Sure, which dates are you looking at, for how many guests, and would you like an apartment with a kitchen or without?', 'Which dates are you looking at, and for how many guests? Would you like an apartment with a kitchen or without?']) assert.equal(onlyDatesQuestion(t), ASK_DATES.en, t);
  assert.equal(onlyDatesQuestion('რა თქმა უნდა, რომელ თარიღებზე გაინტერესებთ, რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?'), ASK_DATES.ka);
  assert.equal(onlyDatesQuestion('Which day would you like to check in? How many guests will you be?'), 'Which day would you like to check in?');
  assert.equal(onlyDatesQuestion("We'll check about the video.\n\nWhich dates are you looking at, and for how many guests?"), `We'll check about the video.\n\n${ASK_DATES.en}`);
  for (const t of ['Which day would you like to check in?', 'How many guests will you be?', 'Yes, there is parking.', 'Until which date would you like to stay?']) assert.equal(onlyDatesQuestion(t), t);
});

test('new Georgian lines: formal, no "!", no Latin letters except unit names and Booking.com', async () => {
  const all = [ASK_DATES.ka];
  const said = ['no kitchen'];
  const w = { kitchen: 'without', kitchenWords: 'no kitchen' };
  for (const r of [await run({ checkOut: '2027-02-11' }), await run({}, data({ MAXELA: NONE, BIG_APT: NONE })), await run({ ...w, adults: 2 }, data({ ROOMS: NONE }), { said }), await run({ ...w, adults: 5 }, data(), { said }), await run({}, data({ ageMin: 800 })), await run({ adults: 12 })]) all.push(r.replyGeorgian);
  for (const t of all) {
    const bare = t.replace(/https?:\S+/g, '').replace(/Triple Room with Private Bathroom|Superior Apartment|Three-Bedroom Deluxe Apartment|Booking(?:\.com)?/g, '');
    assert.doesNotMatch(bare, /[A-Za-z!—]/, t);
  }
});

test('the exact replies survive the reply guards (no "host" removal, line breaks kept)', async () => {
  const { guardReply } = require('./replyGuards');
  const five = { minNights: 5 };
  const results = [await run({}), await run({}, data({ ROOMS: five, MAXELA: five, BIG_APT: five })), await run({}, data({ ROOMS: NONE, MAXELA: NONE, BIG_APT: NONE })), await run({}, data({ MAXELA: NONE, BIG_APT: NONE })),
    await run({}, data({ ROOMS: NONE })), await run({}, data({ ageMin: 800 })), await run({ adults: 12 }), await run({ adults: 5, kitchen: 'without', kitchenWords: 'no kitchen' }, data(), { said: ['no kitchen'] })];
  for (const q of results) for (const [text, guestText] of [[q.replyEnglish, 'is anything free?'], [q.replyGeorgian, 'თავისუფალი გაქვთ?']]) {
    assert.equal(guardReply({ text, escalate: false }, { guestText, sent: [], guest: [], lastOwnerMs: -Infinity, nowMs: NOW, afterReply: false }).plan.text, text);
  }
});

test('no dates yet: no question about a booking either, a new guest has none', () => {
  const name = 'Could you also send me the full name on your booking (or your booking dates)? Then I can find your reservation and send you the right details.';
  assert.equal(onlyDatesQuestion(`${ASK_DATES.en}\n\n${name}`), ASK_DATES.en);
  assert.equal(onlyDatesQuestion(`${ASK_DATES.en}\n\nThere is paid parking under Carrefour.`), `${ASK_DATES.en}\n\nThere is paid parking under Carrefour.`);
  assert.equal(onlyDatesQuestion(name), name, 'without a dates question it stays');
});

test('"we", never "I", and never "we can\'t host you", in every fixed line', async () => {
  const five = { minNights: 5 };
  const all = [ASK_DATES];
  for (const [input, d, o] of [[{}], [{}, data({ ROOMS: NONE, MAXELA: NONE, BIG_APT: NONE })], [{}, data({ ROOMS: five, MAXELA: five, BIG_APT: five })], [{}, data({ ROOMS: { closedArrival: true }, MAXELA: NONE, BIG_APT: NONE })], [{}, data({ MAXELA: NONE, BIG_APT: NONE })],
    [{}, data({ ageMin: 800 })], [{ adults: 12 }], [{ adults: 5, kitchen: 'without', kitchenWords: 'no kitchen' }, data(), { said: ['no kitchen'] }], [{ kitchen: 'without', kitchenWords: 'no kitchen' }, data({ ROOMS: NONE }), { said: ['no kitchen'] }]]) {
    const q = await run(input, d || data(), o || {});
    all.push({ en: q.replyEnglish, ka: q.replyGeorgian });
  }
  for (const { en, ka } of all) {
    assert.doesNotMatch(en, /\b(?:I|me|my|I'll)\b|host/, en);
    assert.doesNotMatch(ka, /შევამოწმო\?|შევამოწმებ |მასპინძლ/, ka);
  }
  const { renderSystemPrompt, SEED } = require('./knowledge/knowledgeBase');
  const prompt = renderSystemPrompt(SEED);
  const part = prompt.slice(prompt.indexOf('Booking, free dates or price inquiry'), prompt.indexOf('Guest asks what their unit has'));
  assert.doesNotMatch(part, /Would you like me|\bI can only/);
});

test('dates the guest never wrote are not checked: the bot asks for the dates', async () => {
  for (const t of ['Hi, how much is an apartment with a kitchen for 2 people? Is there parking?', 'do you have availability?', 'რა ღირს ბინა 2 ადამიანზე?', 'room for 3 guests, 2 beds', 'Сколько стоит номер для 2 человек?', '[5 min ago] how much is it for 2 people?', 'price? 100 gel?']) {
    const r = await run({}, data(), { only: [t] });
    assert.equal(r.replyEnglish, ASK_DATES.en, t);
    assert.equal(r.replyGeorgian, ASK_DATES.ka, t);
  }
  const nights = await run({}, data(), { only: ['Do you have any apartments? For 5 days'] });
  assert.equal(nights.replyEnglish, 'Which day would you like to check in?');
  assert.equal(nights.replyGeorgian, 'რომელ დღეს გსურთ შესვლა?');
  for (const t of ['10-12 Feb', 'from 10 to 12', 'tonight', 'Today and tomorrow', 'next weekend', '10 თებერვალი', '31 დან 2 მდე', 'ხვალ', 'с 10 по 12 февраля', 'завтра', '12 Şubat 2 gece', 'for 2 people from the 10th, 2 nights', 'New Year', 'on Friday for 2 nights', '[image]']) {
    assert.notEqual((await run({}, data(), { only: [t] })).kind, 'ask_dates', t);
  }
  assert.notEqual((await run({}, data(), { only: ['10-12 Feb please', 'we are 2 people'] })).kind, 'ask_dates', 'written in an earlier message');
});

test('enforceQuoteReply: the model\'s own dates question next to the tool\'s reply is not sent twice', async () => {
  const q = await run({}, data(), { only: ['how much for 2 people?'] });
  assert.equal(enforceQuoteReply('Which exact dates would you like, check-in and checkout?\n\nCould you send me the full name on your booking?\n\nThere is paid parking under Carrefour.', q), `${ASK_DATES.en}\n\nThere is paid parking under Carrefour.`);
});

test('days named one by one are nights: "the 10th and 11th" is 2 nights, never "too short"', async () => {
  const q = async (t, over = {}) => (await runAvailabilityTool({ checkIn: '2027-02-10', checkOut: '2027-02-11', ...over }, { load: async () => data(), nowMs: NOW, guestTexts: [t] })).query.checkOut;
  for (const t of ['10 and 11 February, maybe more', '10th and 11th of Feb', '10 და 11 თებერვალს', '10 и 11 февраля']) assert.equal(await q(t), '2027-02-12', t);
  for (const t of ['today and tomorrow', 'დღეს და ხვალ', 'сегодня и завтра']) assert.equal(await q(t, { checkIn: '2027-01-20', checkOut: '2027-01-21' }), '2027-01-22', t);
  for (const t of ['10-11 February', 'from 10 to 11 February', '1 night on the 10th', '2 and 3 people, 10 February to 11 February']) assert.equal(await q(t), '2027-02-11', t);
  assert.equal(await q('10 and 11 February', { checkOut: '2027-02-12' }), '2027-02-12', 'read right: unchanged');
});

test('the Georgian dates question is always the exact line', () => {
  assert.equal(onlyDatesQuestion('გთხოვთ, მოგვწერეთ ზუსტი თარიღები: შესვლისა და გასვლის დღე.'), ASK_DATES.ka);
  assert.equal(onlyDatesQuestion('გამარჯობა, გთხოვთ, მოგვწეროთ ზუსტი თარიღები: შესვლისა და გასვლის დღე.\n\nპარკინგი არ გვაქვს.'), `${ASK_DATES.ka}\n\nპარკინგი არ გვაქვს.`);
});

test('the number of nights is known: only the check-in day is asked, whatever the model wrote', () => {
  const said = ['Do you have any apartments? For 5 days'];
  assert.equal(onlyDatesQuestion(`Yes, we do. ${ASK_DATES.en}`, said), 'Yes, we do. Which day would you like to check in?');
  assert.equal(onlyDatesQuestion(ASK_DATES.ka, ['5 ღამით გაქვთ ბინა?']), 'რომელ დღეს გსურთ შესვლა?');
  assert.equal(onlyDatesQuestion(ASK_DATES.en, ['do you have availability?']), ASK_DATES.en);
});

test('dates we have no rates for are never "fully booked": the Booking.com link with the dates', async () => {
  const far = await run({ checkIn: '2027-06-10', checkOut: '2027-06-15' }, data(), { only: ['10-15 June'] });
  assert.match(far.replyEnglish, /^You can see which of our apartments are free .*checkin=2027-06-10&checkout=2027-06-15/);
  assert.match((await run({}, data({ ROOMS: { rateGel: 0 }, MAXELA: NONE, BIG_APT: NONE }))).replyEnglish, /^You can see which/, 'free but without a price');
  assert.match((await run({ checkIn: '2027-02-27', checkOut: '2027-03-03' }, data({ ROOMS: NONE, MAXELA: NONE, BIG_APT: NONE }))).replyEnglish, /^Unfortunately we're fully booked/, 'a night we know is taken decides');
  assert.equal(far.stale, false, 'no "old price data" alert for this');
});

test('old data: free nights with a closed day are not "fully booked"', async () => {
  const c = { minNights: 5, closedArrival: true };
  assert.match((await run({}, data({ ROOMS: c, MAXELA: NONE, BIG_APT: { ...NONE, minNights: 5 }, ageMin: 120 }))).replyEnglish, /^You can see which|^Sorry, those dates aren't possible/);
  assert.match((await run({}, data({ ROOMS: c, MAXELA: { ...NONE, minNights: 5 }, BIG_APT: { ...NONE, minNights: 5 }, ageMin: 120 }))).replyEnglish, /^Sorry, those dates aren't possible/);
});

test('enforceQuoteReply: an answer about something else is kept, also with "isn\'t available" or "not possible"', async () => {
  const ask = await run({});
  const price = await run({ adults: 3, kitchen: 'without', kitchenWords: 'no kitchen' }, data(), { said: ['no kitchen'] });
  for (const other of ["Private parking isn't available, but there is paid parking under Carrefour.", 'Early check-in is not possible before 15:00.']) {
    assert.equal(enforceQuoteReply(`Would you like a kitchen or without?\n\n${other}`, ask), `${ask.replyEnglish}\n\n${other}`);
    assert.equal(enforceQuoteReply(`${price.replyEnglish}\n\n${other}`, price), `${price.replyEnglish}\n\n${other}`);
  }
  assert.equal(enforceQuoteReply("Unfortunately those rooms aren't free, nothing is available for your dates.", ask), ask.replyEnglish);
});

test('the guest names the unit: that is their kitchen choice, no question', async () => {
  const q = async (...only) => (await run({}, data(), { only })).replyEnglish;
  assert.match(await q('I want to book the Superior Apartment, 10-12 February'), /^Superior Apartment[\s\S]*GEL/);
  assert.match(await q('10-12 February', 'Triple Room please'), /^Triple Room[\s\S]*GEL/);
  assert.match(await q('10-12 February, the three bedroom one'), /Three-Bedroom Deluxe Apartment/);
  assert.match(await q('10-12 February, Superior or Triple?'), /kitchen or without\?$/, 'both named: not a choice');
});
