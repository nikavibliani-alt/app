'use strict';

// "Fully booked until <day>" (owner, 30 Dec 2026): every check-in day the guest
// wrote is checked at once; when none works, the first day something is free for
// at least the minimum stay. Invented rates.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runAvailabilityTool, enforceQuoteReply, firstFreeDay } = require('./availability');

const NOW = Date.parse('2027-01-20T08:00:00Z');
const T = (label, max_guests, fee) => ({ label, listing_deal_pct: 5, extra_guest_fee_gel: fee, quote: true, max_guests });
const DEALS = { mobile_pct: 10, genius_pct: 10, types: { ROOMS: T('Triple Room with Private Bathroom', 4, 1), MAXELA: T('Superior Apartment', 6, 1), BIG_APT: T('Three-Bedroom Deluxe Apartment', 11, 0) } };
const day = (d) => `2027-02-${String(d).padStart(2, '0')}`;
/** 1 to 28 February; `taken` = the booked days of the month, `over` = { day: fields }. */
const nights = (taken = [], over = {}) => Object.fromEntries(Array.from({ length: 28 }, (_, i) => [day(i + 1), { free: taken.includes(i + 1) ? 0 : 2, rateGel: 120, minNights: 2, ...(over[i + 1] || {}) }]));
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const data = ({ ROOMS = nights(range(1, 28)), MAXELA = nights(range(1, 28)), BIG_APT = nights(range(1, 28)), ageMin = 5 } = {}) => ({ deals: DEALS, rates: Object.fromEntries(Object.entries({ ROOMS, MAXELA, BIG_APT }).map(([k, n]) => [k, { updatedAt: new Date(NOW - ageMin * 60000).toISOString(), nights: n }])) });
const run = async (input, d, { bot = [] } = {}) => (await runAvailabilityTool(input, { load: async () => d, nowMs: NOW, guestTexts: ['10 or 11 February'], assistantTexts: bot })).result;
const two = { checkIn: day(10), checkOut: day(13), otherStays: [{ checkIn: day(11), checkOut: day(14) }] };
const OLD = { en: "Unfortunately we're fully booked for those dates. Would you like us to check other dates?", ka: 'სამწუხაროდ, ამ თარიღებზე ყველა ნომერი დაკავებულია. გსურთ, სხვა თარიღები შევამოწმოთ?' };
const CHECKOUT = { en: 'Until which date would you like to stay?', ka: 'რომელ რიცხვამდე გსურთ დარჩენა?' };
const same = (r, want) => assert.deepEqual({ en: r.replyEnglish, ka: r.replyGeorgian }, want);

test('every check-in day booked: fully booked until the first free day, no question and no other dates', async () => {
  const d = data({ MAXELA: nights(range(9, 14)) });
  const until15 = { en: "Unfortunately we're fully booked until 15 February.", ka: 'სამწუხაროდ, 15 თებერვლამდე ყველა ნომერი დაკავებულია.' };
  for (const input of [two, { checkIn: day(10), checkOut: day(13) }, { checkIn: day(10) }, { checkIn: day(10), otherStays: [{ checkIn: day(11) }] }]) {
    const r = await run(input, d);
    same(r, until15);
    assert.equal(r.kind, 'fully_booked');
    assert.equal(r.always, true);
  }
});

test('the first free day must be free for its whole minimum stay, and open for arrival', async () => {
  // 12 and 13 free (2 nights) but the minimum is 3; 15 closed to arrival; 16 is the day.
  const d = data({ MAXELA: nights([9, 10, 11, 14], { 12: { minNights: 3 }, 13: { minNights: 3 }, 15: { closedArrival: true } }) });
  assert.match((await run({ checkIn: day(10), checkOut: day(12) }, d)).replyEnglish, /until 16 February\.$/);
  // One night between two bookings is not free for the minimum of 2.
  assert.match((await run({ checkIn: day(10), checkOut: day(12) }, data({ ROOMS: nights([...range(8, 11), ...range(13, 20)]) }))).replyEnglish, /until 21 February\.$/);
  // Any category counts.
  assert.match((await run({ checkIn: day(10), checkOut: day(12) }, data({ ROOMS: nights(range(8, 20)), BIG_APT: nights(range(8, 17)) }))).replyEnglish, /until 18 February\.$/);
});

test('only units the guests fit in count for the first free day', async () => {
  const d = data({ ROOMS: nights(range(8, 12)), BIG_APT: nights(range(8, 17)) });
  assert.match((await run({ checkIn: day(10), checkOut: day(12), adults: 8 }, d)).replyEnglish, /until 18 February\.$/);
  assert.match((await run({ checkIn: day(10), adults: 8 }, d)).replyEnglish, /until 18 February\.$/);
});

test('data that is old or does not reach that far: the fully-booked line as before', async () => {
  same(await run(two, data()), OLD);
  same(await run({ checkIn: day(10) }, data()), OLD);
  same(await run({ checkIn: day(27), checkOut: day(28) }, data({ MAXELA: nights(range(20, 27)) })), OLD); // the 28th is free, the night after is unknown
  // Old data: never a day from it.
  const old = data({ MAXELA: { ...nights(range(9, 14), Object.fromEntries(range(9, 14).map((x) => [x, { minNights: 5 }]))) }, ROOMS: nights(range(1, 28), Object.fromEntries(range(1, 28).map((x) => [x, { minNights: 5 }]))), BIG_APT: nights(range(1, 28), Object.fromEntries(range(1, 28).map((x) => [x, { minNights: 5 }]))), ageMin: 800 });
  same(await run({ checkIn: day(10), checkOut: day(12) }, old), OLD);
  assert.doesNotMatch((await run(two, { ...data({ MAXELA: nights(range(9, 14)), ageMin: 800 }) })).replyEnglish, /until/);
  same(await run({ checkIn: day(10) }, data({ MAXELA: nights(range(9, 14)), ageMin: 800 })), CHECKOUT);
});

test('a stay whose first nights are free is not "booked until": the line as before', async () => {
  same(await run({ checkIn: day(10), checkOut: day(16) }, data({ MAXELA: nights([14, 15]) })), OLD);
  // Something is free between the two days the guest gave.
  same(await run({ checkIn: day(10), checkOut: day(12), otherStays: [{ checkIn: day(20), checkOut: day(22) }] }, data({ MAXELA: nights([9, 10, 11, ...range(16, 22)]) })), OLD);
});

test('one of the days works: that stay is answered, and the reply says for which dates', async () => {
  const d = data({ MAXELA: nights([10]) });
  const r = await run(two, d);
  assert.match(r.replyEnglish, /^Check-in 11 February, checkout 14 February:\n\nFor those dates only the Superior Apartment is available/);
  assert.match(r.replyGeorgian, /^შესვლა 11 თებერვალს, გასვლა 14 თებერვალს:\n\nამ თარიღებზე თავისუფალია მხოლოდ Superior Apartment/);
  assert.match(r.options.find((o) => o.available).bookingLink, /checkin=2027-02-11&checkout=2027-02-14/);
  // The price block keeps the dates when the model wrote its own text.
  assert.equal(enforceQuoteReply('The Superior Apartment is free from the 11th.', r), r.replyEnglish);
  // One day only: no dates line.
  assert.match((await run({ checkIn: day(11), checkOut: day(14) }, d)).replyEnglish, /^For those dates only/);
});

test('a check-in day without a checkout: only the checkout is asked, when something is free', async () => {
  const d = data({ MAXELA: nights([10]) });
  same(await run({ checkIn: day(12) }, d), CHECKOUT);
  same(await run({ checkIn: day(10), otherStays: [{ checkIn: day(11) }] }, d), CHECKOUT);
  // Free but closed to arrival is not "fully booked".
  same(await run({ checkIn: day(10) }, data({ MAXELA: nights([], { 10: { closedArrival: true } }) })), CHECKOUT);
});

test('bad or past days in otherStays are left out, a past check-in is still an error', async () => {
  const d = data({ MAXELA: nights(range(9, 14)) });
  for (const otherStays of [[{ checkIn: 'x' }, null, { checkIn: '2026-02-11' }], 'soon', [{ checkIn: day(11), checkOut: day(9) }]]) assert.match((await run({ checkIn: day(10), checkOut: day(13), otherStays }, d)).replyEnglish, /until 15 February/);
  assert.equal((await run({ checkIn: '2027-01-02' }, d)).ok, false);
  assert.equal((await run({ checkIn: day(10), checkOut: 'x' }, d)).ok, false);
});

test('nothing about dates is added after "fully booked until", other answers stay', async () => {
  const r = await run(two, data({ MAXELA: nights(range(9, 14)) }));
  const model = "Unfortunately we're fully booked until 15 February. Would you like us to check other dates?\n\nOnce you confirm the dates, write to us and we'll check.\n\nWe are at Zhiuli Shartava 35/37.";
  assert.equal(enforceQuoteReply(model, r), `${r.replyEnglish}\n\nWe are at Zhiuli Shartava 35/37.`);
  const ka = 'სამწუხაროდ, დაკავებულია.\n\nროცა თარიღს დააზუსტებთ, მოგვწერეთ შესვლისა და გასვლის დღე.\n\nმისამართია ჟიული შარტავას 35/37.';
  assert.equal(enforceQuoteReply(ka, r), `${r.replyGeorgian}\n\nმისამართია ჟიული შარტავას 35/37.`);
});

test('month names in Georgian; no unit data is never a day', () => {
  assert.equal(firstFreeDay(day(1), []), null);
  assert.equal(firstFreeDay(day(1), [{}]), null);
  assert.equal(firstFreeDay(day(1), [nights([1, 2]), {}]), null, 'a category without data: unknown');
  assert.equal(firstFreeDay(day(1), [nights([1, 2])]), day(3));
});

test('the checkout question goes out once, also when the model wrote it itself', async () => {
  const r = await run({ checkIn: day(12) }, data({ MAXELA: nights([10]) }));
  assert.equal(enforceQuoteReply(CHECKOUT.ka, r), CHECKOUT.ka);
  assert.equal(enforceQuoteReply('გამარჯობა, რომელ რიცხვამდე დარჩებით?', r), CHECKOUT.ka);
  assert.equal(enforceQuoteReply(`${CHECKOUT.en}\n\nThere is paid parking under Carrefour.`, r), `${CHECKOUT.en}\n\nThere is paid parking under Carrefour.`);
});
