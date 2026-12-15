'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  quoteStay, enforceQuoteReply, stayNightDates, bookingLink, bookingPrices, chooseUnits, roundGel, toolResult, runAvailabilityTool, availabilityEndpoint, CHECK_AVAILABILITY_TOOL, UNIT_FACTS,
} = require('./availability');
const { SEED } = require('./knowledge/knowledgeBase');

// settings/booking_deals as in Firestore on 2026-12-07, with the owner's fix of
// the same day: ROOMS max_guests 4 and BIG_APT 11 (were 3 and 10).
const REAL_DEALS = {
  mobile_pct: 10,
  last_minute: { pct: 16, max_days_before: 1 },
  direct_discount_pct: 10,
  genius_pct: 10,
  last_checked: '2026-12-04',
  types: {
    BIG_APT: { label: 'Three-Bedroom Deluxe Apartment', listing_deal_pct: 5, extra_guest_fee_gel: 0, quote: true, max_guests: 11 },
    ROOMS: { label: 'Triple Room with Private Bathroom', listing_deal_pct: 5, extra_guest_fee_gel: 1, quote: true, max_guests: 4 },
    MAXELA: { label: 'Superior Apartment', listing_deal_pct: 5, extra_guest_fee_gel: 1, quote: true, max_guests: 6 },
    FREEDOM: { label: 'Studio - Split Level', listing_deal_pct: 0, extra_guest_fee_gel: 10, quote: true, max_guests: 3 },
  },
};
const UPDATED = '2026-12-03T10:00:00Z';
const night = (over = {}) => ({ free: 2, rateGel: 120, minNights: 2, closed: false, closedArrival: false, closedDeparture: false, ...over });
/** live_rates for every type: the same night on every date from..to (inclusive). */
function rates(from, to, over = {}) {
  const nights = {};
  for (let d = from; d <= to; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10)) nights[d] = night(over);
  return Object.fromEntries(['ROOMS', 'MAXELA', 'BIG_APT', 'FREEDOM', 'VGL'].map((c) => [c, { updatedAt: UPDATED, nights: { ...nights } }]));
}
const pick = (r, code) => r.types.find((t) => t.code === code);
const Q = (over = {}) => ({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, today: '2026-12-03', ...over });
const quote = (code, checkIn, checkOut, today, rateGel) => pick(quoteStay(Q({ checkIn, checkOut, today }), { rates: rates(checkIn, checkOut, { rateGel }), deals: REAL_DEALS }), code);
const SHARTAVA = ['ROOMS', 'MAXELA', 'BIG_APT'];

test('owner examples with the real booking_deals (2 adults)', () => {
  const cases = [
    ['ROOMS', '2026-12-05', '2026-12-07', '2026-12-03', 120, 196, 230],
    ['ROOMS', '2026-12-05', '2026-12-10', '2026-12-04', 120, 457, 575], // 1 day before: last minute 16%
    ['ROOMS', '2027-02-08', '2027-02-10', '2026-12-03', 90, 147, 173],
  ];
  for (const [code, ci, co, today, rate, low, high] of cases) {
    const t = quote(code, ci, co, today, rate);
    assert.equal(t.available, true, `${code} ${ci}`);
    assert.deepEqual([t.bookingLowGel, t.bookingHighGel], [low, high], `${code} ${ci}->${co}`);
  }
  // FREEDOM 3 -> 5 Feb at 180: the formula still gives the owner's 308 / 380
  // (FREEDOM itself is no longer quoted, see below).
  assert.deepEqual(bookingPrices({ nightRates: [180, 180], guests: 2, daysBefore: 62 }, REAL_DEALS.types.FREEDOM, REAL_DEALS), { low: 308, high: 380 });
});

test('Freedom Square studios are never quoted, even with quote: true', () => {
  const r = quoteStay(Q(), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS });
  assert.deepEqual(r.types.map((t) => t.code), ['BIG_APT', 'ROOMS', 'MAXELA']);
  assert.equal(bookingLink('FREEDOM', { checkIn: '2027-02-03', checkOut: '2027-02-05', adults: 2 }), null);
  const renamed = { ...REAL_DEALS, types: { ...REAL_DEALS.types, ROOMS: { ...REAL_DEALS.types.ROOMS, label: 'Freedom Square Studio' } } };
  assert.equal(pick(quoteStay(Q(), { rates: rates('2027-02-08', '2027-02-10'), deals: renamed }), 'ROOMS'), undefined);
});

test('any 1-night stay is not available (even if the night says minNights 1)', () => {
  const r = quoteStay(Q({ checkOut: '2027-02-09' }), { rates: rates('2027-02-08', '2027-02-09', { minNights: 1 }), deals: REAL_DEALS });
  for (const code of SHARTAVA) assert.deepEqual([pick(r, code).available, pick(r, code).reason], [false, 'min_stay'], code);
});

test('only types with quote: true and a Booking.com page, never VGL; label as written', () => {
  const deals = { ...REAL_DEALS, types: { ...REAL_DEALS.types, VGL: { label: 'VGL Apartment', quote: true, max_guests: 4 }, XCV: { label: 'XCV', quote: true }, MAXELA: { ...REAL_DEALS.types.MAXELA, quote: false } } };
  const r = quoteStay(Q(), { rates: rates('2027-02-08', '2027-02-10'), deals });
  assert.deepEqual(r.types.map((t) => [t.code, t.label]), [['BIG_APT', 'Three-Bedroom Deluxe Apartment'], ['ROOMS', 'Triple Room with Private Bathroom']]);
});

test('base is the sum over the nights, extra guest fee per guest after the first', () => {
  const nights = { '2027-02-08': night({ rateGel: 90 }), '2027-02-09': night({ rateGel: 110 }) };
  const all = Object.fromEntries(SHARTAVA.map((c) => [c, { updatedAt: UPDATED, nights }]));
  const t = pick(quoteStay(Q({ children: 1 }), { rates: all, deals: REAL_DEALS }), 'MAXELA');
  // (90 + 1 x 2) + (110 + 1 x 2) = 204; high 204 x 0.95 = 193.8 -> 194, low 204 x 0.9 x 0.9 = 165.24 -> 165
  assert.deepEqual([t.bookingLowGel, t.bookingHighGel, t.nights], [165, 194, 2]);
  // FREEDOM's 10 GEL fee: (90 + 20) + (110 + 20) = 240 -> 194 / 240
  assert.deepEqual(bookingPrices({ nightRates: [90, 110], guests: 3, daysBefore: 60 }, REAL_DEALS.types.FREEDOM, REAL_DEALS), { low: 194, high: 240 });
});

test('unit facts match the knowledge base (beds and guest counts the bot already has)', () => {
  assert.match(UNIT_FACTS.ROOMS.en, new RegExp(`up to ${SEED.unitTypes.triple.maxGuests} guests`));
  assert.match(UNIT_FACTS.MAXELA.en, new RegExp(`up to ${SEED.unitTypes.superior.maxGuests} guests`));
  assert.match(UNIT_FACTS.BIG_APT.en, new RegExp(`up to ${SEED.unitTypes.threeBedroom.maxGuests} guests plus ${SEED.unitTypes.threeBedroom.maxBabies} baby`));
  assert.deepEqual([UNIT_FACTS.ROOMS.kitchen, UNIT_FACTS.MAXELA.kitchen, UNIT_FACTS.BIG_APT.kitchen], [SEED.unitTypes.triple.kitchen, SEED.unitTypes.superior.kitchen, SEED.unitTypes.threeBedroom.kitchen]);
  assert.equal(REAL_DEALS.types.ROOMS.max_guests, SEED.unitTypes.triple.maxGuests);
  assert.equal(REAL_DEALS.types.BIG_APT.max_guests, SEED.unitTypes.threeBedroom.maxGuests);
  for (const f of Object.values(UNIT_FACTS)) assert.doesNotMatch(f.ka, /[A-Za-z!—]/);
});

test('kitchen choice: without = Triple Room; with = Superior up to 6, else Three-Bedroom; any = all that fit', () => {
  const r = (adults) => quoteStay(Q({ adults }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS });
  const codes = (adults, kitchen) => chooseUnits(r(adults).types, kitchen, adults).types.map((t) => t.code);
  assert.deepEqual(codes(2, 'without'), ['ROOMS']);
  assert.deepEqual(codes(4, 'without'), ['ROOMS']);
  assert.equal(chooseUnits(r(4).types, 'without', 4).roomWithoutKitchenFits, null);
  assert.equal(chooseUnits(r(6).types, 'without', 6).roomWithoutKitchenFits, 4);
  assert.deepEqual(codes(2, 'with'), ['MAXELA']);
  assert.deepEqual(codes(5, 'with'), ['MAXELA']);
  assert.deepEqual(codes(6, 'with'), ['MAXELA']);
  assert.deepEqual(codes(7, 'with'), ['BIG_APT']);
  assert.deepEqual(codes(8, 'with'), ['BIG_APT']);
  assert.deepEqual(codes(2, 'any'), ['BIG_APT', 'ROOMS', 'MAXELA']);
});

test('toolResult by kitchen: only the chosen units, beds and guests after the label', () => {
  const nowMs = Date.parse('2026-12-03T10:20:00Z');
  const r = (adults) => quoteStay(Q({ adults }), { rates: rates('2027-02-08', '2027-02-10', { rateGel: 90 }), deals: REAL_DEALS });
  const without = toolResult(r(2), nowMs, { kitchen: 'without', guests: 2 });
  assert.equal(without.replyEnglish, 'Triple Room with Private Bathroom (1 double bed, 1 single bed, 1 sofa bed, up to 4 guests), 2 nights\nOn Booking.com: about 147–173 GEL (the lower price is for Booking members, in the app)');
  assert.equal(without.replyGeorgian, 'Triple Room with Private Bathroom (1 ორადგილიანი საწოლი, 1 ერთადგილიანი საწოლი, 1 გასაშლელი დივანი, 4 სტუმრამდე), 2 ღამე\nBooking.com-ზე: დაახლოებით 147–173 ლარი (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში)');
  const tooBig = toolResult(r(6), nowMs, { kitchen: 'without', guests: 6 });
  assert.deepEqual([tooBig.roomWithoutKitchenFits, 'replyEnglish' in tooBig, 'options' in tooBig], [4, false, false]);
  // 8 guests with a kitchen: Three-Bedroom only, 180 -> 146 / 171
  assert.equal(toolResult(r(8), nowMs, { kitchen: 'with', guests: 8 }).replyEnglish, 'Three-Bedroom Deluxe Apartment (3 bedrooms, 4 double beds, 3 sofa beds, up to 11 guests plus 1 baby), 2 nights\nOn Booking.com: about 146–171 GEL (the lower price is for Booking members, in the app)');
  // 5 guests with a kitchen: Superior only, (90 + 4) x 2 = 188 -> 152 / 179
  assert.equal(toolResult(r(5), nowMs, { kitchen: 'with', guests: 5 }).replyEnglish, 'Superior Apartment (2 double beds, 2 sofas, up to 6 guests), 2 nights\nOn Booking.com: about 152–179 GEL (the lower price is for Booking members, in the app)');
  // 12 guests with a kitchen: too many for the Three-Bedroom
  assert.deepEqual(toolResult(r(12), nowMs, { kitchen: 'with', guests: 12 }).options, [{ label: 'Three-Bedroom Deluxe Apartment', available: false, reason: 'too many guests for this unit', maxGuests: 11 }]);
  // Superior booked out: nothing offered with a kitchen for 2 (no other unit swapped in)
  const full = rates('2027-02-08', '2027-02-10', { rateGel: 90 });
  full.MAXELA.nights['2027-02-08'] = night({ free: 0 });
  const noSup = toolResult(quoteStay(Q(), { rates: full, deals: REAL_DEALS }), nowMs, { kitchen: 'with', guests: 2 });
  assert.deepEqual(['replyEnglish' in noSup, noSup.options], [false, [{ label: 'Superior Apartment', available: false, reason: 'not free' }]]);
});

test('not free, closed, closed on arrival, closed on departure, missing night', () => {
  const cases = [
    [{ '2027-02-09': night({ free: 0 }) }, 'not_free'],
    [{ '2027-02-08': night({ closed: true }) }, 'closed'],
    [{ '2027-02-08': night({ closedArrival: true }) }, 'closed_arrival'],
    [{ '2027-02-10': night({ closedDeparture: true }) }, 'closed_departure'],
    [{ '2027-02-09': undefined }, 'missing_night'],
  ];
  for (const [patch, reason] of cases) {
    const r = rates('2027-02-08', '2027-02-10');
    for (const doc of Object.values(r)) {
      Object.assign(doc.nights, patch);
      Object.keys(doc.nights).forEach((k) => doc.nights[k] === undefined && delete doc.nights[k]);
    }
    const t = pick(quoteStay(Q(), { rates: r, deals: REAL_DEALS }), 'ROOMS');
    assert.deepEqual([t.available, t.reason, t.bookingLowGel, t.bookingLink], [false, reason, null, null], reason);
  }
});

test('closedArrival on a middle night or closedDeparture on a stayed night does not block', () => {
  const r = rates('2027-02-08', '2027-02-11');
  for (const doc of Object.values(r)) doc.nights['2027-02-09'] = night({ closedArrival: true, closedDeparture: true });
  assert.equal(pick(quoteStay(Q({ checkOut: '2027-02-11' }), { rates: r, deals: REAL_DEALS }), 'ROOMS').available, true);
});

test('min stay: minNights of the check-in night', () => {
  const t = pick(quoteStay(Q({ checkIn: '2026-12-30', checkOut: '2027-01-02' }), { rates: rates('2026-12-30', '2027-01-02', { minNights: 5 }), deals: REAL_DEALS }), 'ROOMS');
  assert.deepEqual([t.reason, t.minNights], ['min_stay', 5]);
  const later = rates('2027-02-08', '2027-02-10');
  for (const doc of Object.values(later)) doc.nights['2027-02-09'] = night({ minNights: 5 });
  assert.equal(pick(quoteStay(Q(), { rates: later, deals: REAL_DEALS }), 'ROOMS').available, true, 'a later night\'s minNights does not count');
});

test('too many guests is its own reason, not "not free"', () => {
  const r = quoteStay(Q({ adults: 5 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS });
  assert.deepEqual(r.types.map((t) => [t.code, t.reason]), [['BIG_APT', null], ['ROOMS', 'too_many_guests'], ['MAXELA', null]]);
  assert.equal(pick(quoteStay(Q({ adults: 4 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), 'ROOMS').available, true, 'the Triple Room fits 4');
  assert.equal(pick(quoteStay(Q({ adults: 9, children: 2 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), 'BIG_APT').available, true, 'the Three-Bedroom fits 11');
  const all = quoteStay(Q({ adults: 10, children: 2 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS });
  assert.ok(all.types.every((t) => t.reason === 'too_many_guests'));
});

test('last minute counts only within max_days_before; the high price never takes it', () => {
  assert.equal(quote('ROOMS', '2026-12-05', '2026-12-07', '2026-12-03', 120).bookingLowGel, 196); // 2 days: mobile 10
  assert.equal(quote('ROOMS', '2026-12-05', '2026-12-07', '2026-12-04', 120).bookingLowGel, 183); // 1 day: 242 x 0.9 x 0.84 = 182.95
  assert.equal(quote('ROOMS', '2026-12-05', '2026-12-07', '2026-12-04', 120).bookingHighGel, 230);
});

test('rounding: whole GEL, half up', () => {
  assert.deepEqual([roundGel(172.5), roundGel(172.49), roundGel(172.4999999999), roundGel(196.02), roundGel(574.75)], [173, 172, 173, 196, 575]);
});

test('Booking.com link with the stay filled in; children only when there are any', () => {
  assert.equal(bookingLink('MAXELA', { checkIn: '2026-12-20', checkOut: '2026-12-22', adults: 2, children: 0 }),
    'https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=2026-12-20&checkout=2026-12-22&group_adults=2&no_rooms=1');
  assert.equal(bookingLink('BIG_APT', { checkIn: '2027-02-03', checkOut: '2027-02-05', adults: 8, children: 1 }),
    'https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=2027-02-03&checkout=2027-02-05&group_adults=8&no_rooms=1&group_children=1');
  assert.equal(bookingLink('VGL', { checkIn: '2027-02-03', checkOut: '2027-02-05', adults: 2 }), null);
  assert.equal(quote('ROOMS', '2027-02-08', '2027-02-10', '2026-12-03', 90).bookingLink, 'https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=2027-02-08&checkout=2027-02-10&group_adults=2&no_rooms=1');
});

test('stayNightDates and bad requests', () => {
  assert.deepEqual(stayNightDates('2026-12-30', '2027-01-02'), ['2026-12-30', '2026-12-31', '2027-01-01']);
  for (const bad of [{ checkOut: '2027-02-08' }, { checkIn: '8 Feb' }, { adults: 0 }, { today: '2027-02-09' }]) assert.equal(quoteStay(Q(bad), {}).ok, false);
});

test('toolResult: stale or missing data gives no prices; fresh data gives prices, nights, link and reasons', () => {
  const r = quoteStay(Q({ adults: 5 }), { rates: rates('2027-02-08', '2027-02-10', { rateGel: 90 }), deals: REAL_DEALS });
  const fresh = toolResult(r, Date.parse('2026-12-03T10:20:00Z'));
  assert.equal(fresh.stale, false);
  assert.deepEqual(fresh.options.find((o) => o.label === 'Triple Room with Private Bathroom'), { label: 'Triple Room with Private Bathroom', available: false, reason: 'too many guests for this unit', maxGuests: 4 });
  assert.deepEqual(Object.keys(fresh.options.find((o) => o.label === 'Superior Apartment')), ['label', 'available', 'nights', 'bookingLowGel', 'bookingHighGel', 'bookingLink']);
  // Ready-made reply (kitchen any): every free unit, none of the too-small ones, exact prices
  // (5 adults, 90 GEL: Three-Bedroom 180 -> 146 / 171; Superior 2 x 94 = 188 -> 152 / 179).
  assert.equal(fresh.replyEnglish, 'Three-Bedroom Deluxe Apartment (3 bedrooms, 4 double beds, 3 sofa beds, up to 11 guests plus 1 baby), 2 nights\nOn Booking.com: about 146–171 GEL (the lower price is for Booking members, in the app)\n\nSuperior Apartment (2 double beds, 2 sofas, up to 6 guests), 2 nights\nOn Booking.com: about 152–179 GEL (the lower price is for Booking members, in the app)');
  assert.equal(fresh.replyGeorgian.split('\n\n')[1], 'Superior Apartment (2 ორადგილიანი საწოლი, 2 დივანი, 6 სტუმრამდე), 2 ღამე\nBooking.com-ზე: დაახლოებით 152–179 ლარი (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში)');
  const none = toolResult(quoteStay(Q({ adults: 12 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), Date.parse('2026-12-03T10:20:00Z'));
  assert.equal('replyEnglish' in none, false);
  const stale = toolResult(r, Date.parse('2026-12-03T10:31:00Z'));
  assert.equal(stale.stale, true);
  assert.doesNotMatch(JSON.stringify(stale), /Gel|GEL|ლარი|available/, 'stale: no price and nothing about free units');
  assert.equal(toolResult(quoteStay(Q({ today: undefined }), { rates: {}, deals: REAL_DEALS }), Date.now()).stale, true, 'missing data counts as stale');
  assert.equal(toolResult(quoteStay(Q(), { rates: {}, deals: {} }), Date.now()).ok, false, 'no units at all: ok false');
});

test('toolResult, stale data (owner, 8 Dec): the unit that fits and the Booking.com link with the dates, no price', () => {
  const stay = { checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0 };
  const link = 'https://www.booking.com/hotel/ge/maxela-apartments.html?checkin=2027-02-08&checkout=2027-02-10&group_adults=2&no_rooms=1';
  // Old data and nothing free in it: the link is still given (the guest sees the truth on Booking.com).
  const old = quoteStay(Q(), { rates: rates('2027-02-08', '2027-02-10', { free: 0 }), deals: REAL_DEALS });
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  const withK = toolResult(old, nowMs, { kitchen: 'with', guests: 2, stay });
  assert.equal(withK.stale, true);
  assert.equal(withK.replyEnglish, `Superior Apartment (2 double beds, 2 sofas, up to 6 guests) fits your stay.\nYou can see the current price and book it on Booking.com here: ${link}\nPlease choose "Superior Apartment" there.`);
  assert.equal(withK.replyGeorgian, `Superior Apartment (2 ორადგილიანი საწოლი, 2 დივანი, 6 სტუმრამდე) თქვენს მოთხოვნას შეესაბამება.\nმიმდინარე ფასის ნახვა და დაჯავშნა შეგიძლიათ Booking.com-ზე: ${link}\nგთხოვთ, იქ აირჩიოთ „Superior Apartment“.`);
  assert.deepEqual(withK.options, [{ label: 'Superior Apartment', fits: true, bookingLink: link }]);
  assert.match(toolResult(old, nowMs, { kitchen: 'without', guests: 2, stay }).replyEnglish, /^Triple Room with Private Bathroom \(1 double bed, 1 single bed, 1 sofa bed, up to 4 guests\) fits your stay\./);
  const stay8 = { ...stay, adults: 8 };
  assert.match(toolResult(quoteStay(Q({ adults: 8 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), nowMs, { kitchen: 'with', guests: 8, stay: stay8 }).replyEnglish, /^Three-Bedroom Deluxe Apartment .* fits your stay\.\n.*group_adults=8/);
  // It doesn't matter: every unit that fits, one link.
  const any = toolResult(old, nowMs, { kitchen: 'any', guests: 2, stay }).replyEnglish;
  assert.equal(any, `These units fit your stay:\nTriple Room with Private Bathroom (1 double bed, 1 single bed, 1 sofa bed, up to 4 guests)\nSuperior Apartment (2 double beds, 2 sofas, up to 6 guests)\nThree-Bedroom Deluxe Apartment (3 bedrooms, 4 double beds, 3 sofa beds, up to 11 guests plus 1 baby)\nYou can see the current prices and book on Booking.com here: ${link}\nPlease choose one of them there.`);
  // Same rules as fresh data: too many guests for the room, for every unit, and the 2-night minimum.
  assert.equal(toolResult(quoteStay(Q({ adults: 6 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), nowMs, { kitchen: 'without', guests: 6, stay }).roomWithoutKitchenFits, 4);
  const twelve = toolResult(quoteStay(Q({ adults: 12 }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), nowMs, { kitchen: 'any', guests: 12, stay });
  assert.equal('replyEnglish' in twelve, false);
  assert.ok(twelve.options.every((o) => o.reason === 'too many guests for this unit'));
  const oneNight = toolResult(quoteStay(Q({ checkOut: '2027-02-09' }), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), nowMs, { kitchen: 'with', guests: 2, stay });
  assert.deepEqual(oneNight.options, [{ label: 'Superior Apartment', available: false, reason: 'minimum stay not met', minNights: 2 }]);
});

test('enforceQuoteReply, stale data: the link-only reply goes first, other answers follow', () => {
  const stay = { checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0 };
  const quote = toolResult(quoteStay(Q(), { rates: rates('2027-02-08', '2027-02-10'), deals: REAL_DEALS }), Date.parse('2026-12-03T12:00:00Z'), { kitchen: 'with', guests: 2, stay });
  const parking = "As for parking, we don't have private parking, but there is paid parking underneath Carrefour.";
  const model = `Here is what fits:\n\nThe Superior Apartment would suit you, see https://www.booking.com/hotel/ge/maxela-apartments.html for prices.\n\n${parking}`;
  assert.equal(enforceQuoteReply(model, quote), `${quote.replyEnglish}\n\n${parking}`);
  assert.equal(enforceQuoteReply('მიმდინარე ფასს Booking.com-ზე ნახავთ.', quote), quote.replyGeorgian);
  assert.equal(enforceQuoteReply('Would you like an apartment with a kitchen or without?', quote), 'Would you like an apartment with a kitchen or without?', 'a question is left alone');
});

test('runAvailabilityTool: Tbilisi today, summary line, never throws', async () => {
  const nowMs = Date.parse('2026-12-03T10:10:00Z');
  const load = async () => ({ rates: rates('2027-02-08', '2027-02-10', { rateGel: 90 }), deals: REAL_DEALS });
  const ok = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'without', kitchenWords: 'no kitchen' }, { load, nowMs });
  assert.equal(ok.query.today, '2026-12-03');
  assert.equal(ok.summary, 'kitchen without ("no kitchen"): Triple Room with Private Bathroom: 147-173');
  const big = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 6, children: 0, kitchen: 'without', kitchenWords: 'no kitchen' }, { load, nowMs });
  assert.equal(big.summary, 'kitchen without: room fits only 4');
  assert.equal(ok.staleMinutes, null);
  // Stale data: the summary says so, and staleMinutes is the data's age (the owner alert uses it).
  const old = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'with', kitchenWords: 'with a kitchen' }, { load, nowMs: nowMs + 50 * 60e3 });
  assert.equal(old.staleMinutes, 60);
  assert.equal(old.summary, 'stale data (60 min old), no price: kitchen with ("with a kitchen"): Superior Apartment: fits, link only');
  assert.match(old.result.replyEnglish, /checkin=2027-02-08&checkout=2027-02-10&group_adults=2/);
  // The kitchen choice must come from the guest's own words
  const noWords = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'any' }, { load, nowMs });
  assert.equal(noWords.result.needKitchen, true);
  assert.equal('replyEnglish' in noWords.result, false);
  const guestTexts = ['Hi, do you have a room for 2 people 20-22 December? Is there parking?'];
  const invented = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'any', kitchenWords: "doesn't matter" }, { load, nowMs, guestTexts });
  assert.equal(invented.result.needKitchen, true, 'words the guest never wrote');
  for (const kitchenWords of ['room', 'a room', 'room for 2 people', 'apartment', 'ბინა']) {
    const r = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'any', kitchenWords }, { load, nowMs, guestTexts: ['do you have a room for 2 people? apartment ბინა'] });
    assert.equal(r.result.needKitchen, true, kitchenWords);
  }
  const said = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'with', kitchenWords: 'With  a Kitchen' }, { load, nowMs, guestTexts: [...guestTexts, 'with a kitchen please'] });
  assert.equal(said.result.needKitchen, undefined);
  assert.match(said.result.replyEnglish, /^Superior Apartment/);
  const noKitchen = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchenWords: 'any' }, { load, nowMs });
  assert.equal(noKitchen.query.kitchen, 'any');
  const failed = await runAvailabilityTool({ checkIn: '2027-02-08', checkOut: '2027-02-10', adults: 2, children: 0, kitchen: 'any', kitchenWords: 'any' }, { load: async () => { throw new Error('down'); }, nowMs });
  assert.deepEqual(failed.result, { ok: false, error: 'availability data could not be read' });
});

test('test endpoint: needs the secret token, returns the quote and what the bot sees', async () => {
  const load = async () => ({ rates: rates('2027-02-08', '2027-02-10', { rateGel: 90 }), deals: REAL_DEALS });
  const nowMs = Date.parse('2026-12-03T10:05:00Z');
  const params = { checkIn: '2027-02-08', checkOut: '2027-02-10', adults: '2' };
  assert.equal((await availabilityEndpoint(params, { token: 'nope', expected: 'secret-1', load, nowMs })).status, 403);
  assert.equal((await availabilityEndpoint(params, { token: '', expected: '', load, nowMs })).status, 403);
  assert.equal((await availabilityEndpoint(params, { token: 'secret-1', expected: undefined, load, nowMs })).status, 403);
  const r = await availabilityEndpoint(params, { token: 'secret-1', expected: 'secret-1', load, nowMs });
  assert.equal(r.status, 200);
  assert.equal(r.body.dataAgeMinutes, 5);
  assert.equal(pick(r.body, 'ROOMS').bookingLowGel, 147);
  assert.equal(r.body.botSees.stale, false);
  assert.equal((await availabilityEndpoint({ ...params, checkOut: '2027-02-07' }, { token: 'secret-1', expected: 'secret-1', load, nowMs })).status, 400);
});

test('tool definition is fixed (part of the cached prompt prefix)', () => {
  assert.equal(CHECK_AVAILABILITY_TOOL.name, 'check_availability');
  assert.deepEqual(CHECK_AVAILABILITY_TOOL.input_schema.required, ['checkIn', 'checkOut'], '15 Dec: the dates alone are enough for the first check');
  assert.deepEqual(CHECK_AVAILABILITY_TOOL.input_schema.properties.kitchen.enum, ['with', 'without', 'any']);
});

test('enforceQuoteReply: the full computed list first, then the answer to anything else; others unchanged', () => {
  const quote = { replyEnglish: 'A (beds), 2 nights\nOn Booking.com: about 1–2 GEL (x)\n\nB (beds), 2 nights\nOn Booking.com: about 3–4 GEL (x)', replyGeorgian: 'A (beds), 2 ღამე\nBooking.com-ზე: დაახლოებით 1–2 ლარი (x)', options: [{ label: 'A' }, { label: 'B' }] };
  assert.equal(enforceQuoteReply('Here you go:\nA, 2 nights\nOn Booking.com: about 1–2 GEL (x)', quote), quote.replyEnglish);
  assert.equal(enforceQuoteReply('Here are the options:\n\nA, 2 nights\nOn Booking.com: about 1–2 GEL (x)', quote), quote.replyEnglish);
  // A dropped unit is put back, and the parking answer is kept after the list.
  assert.equal(enforceQuoteReply('A, 2 nights\nOn Booking.com: about 1–2 GEL (x)\n\nWe do not have private parking, but there is paid parking nearby.', quote),
    `${quote.replyEnglish}\n\nWe do not have private parking, but there is paid parking nearby.`);
  assert.equal(enforceQuoteReply('We do not have private parking.\n\nA, 2 nights\nOn Booking.com: about 1–2 GEL (x)\n\nB\nOn Booking.com: about 3–4 GEL (x)', quote),
    `${quote.replyEnglish}\n\nWe do not have private parking.`);
  assert.equal(enforceQuoteReply('A, 2 ღამე\nBooking.com-ზე: დაახლოებით 1–2 ლარი', quote), quote.replyGeorgian);
  assert.equal(enforceQuoteReply('How many guests will you be?', quote), 'How many guests will you be?');
  assert.equal(enforceQuoteReply('On Booking.com: about 5–6 GEL', null), 'On Booking.com: about 5–6 GEL');
});

// 15 Dec 2026 (owner, from a 31 Dec chat): the dates are checked first, before guests or the kitchen are asked.
const NOTHING_FREE = { en: 'Unfortunately nothing is free for those dates. Would you like me to check other dates?', ka: 'სამწუხაროდ, ამ თარიღებზე თავისუფალი ნომერი არ გვაქვს. გსურთ, სხვა თარიღები შევამოწმო?' };
const NOT_POSSIBLE = { en: "Sorry, those dates aren't possible. Would you like me to check other dates?", ka: 'სამწუხაროდ, ამ თარიღებზე დაჯავშნა ვერ მოხერხდება. გსურთ, სხვა თარიღები შევამოწმო?' };
const minStayLine = (n) => ({ en: `For those dates the minimum stay is ${n} nights. Would you like me to check a stay of ${n} nights?`, ka: `ამ თარიღებზე მინიმალური ყოფნა ${n} ღამეა. გსურთ, ${n} ღამეზე შევამოწმო?` });
const NY = { checkIn: '2027-12-30', checkOut: '2028-01-01' };
const nyNow = Date.parse('2027-12-15T10:05:00Z');
const nyLoad = (over = {}, perType = {}) => async () => {
  const r = rates('2027-12-28', '2028-01-06', over);
  for (const [code, nights] of Object.entries(perType)) for (const [d, n] of Object.entries(nights)) r[code].nights[d] = { ...r[code].nights[d], ...n };
  for (const c of Object.keys(r)) r[c].updatedAt = '2027-12-15T10:00:00Z';
  return { rates: r, deals: REAL_DEALS };
};

test('dates first: only the dates given, nothing free: the fixed reply, no question about guests or the kitchen', async () => {
  const out = await runAvailabilityTool(NY, { load: nyLoad({ free: 0 }), nowMs: nyNow });
  assert.equal(out.result.replyEnglish, NOTHING_FREE.en);
  assert.equal(out.result.replyGeorgian, NOTHING_FREE.ka);
  assert.equal(out.result.available, false);
  assert.equal(out.result.needGuests, undefined);
  assert.equal(out.result.needKitchen, undefined);
  assert.match(out.summary, /^dates first: nothing free/);
  // guests known, kitchen not said: the same
  const g = await runAvailabilityTool({ ...NY, adults: 3, children: 0 }, { load: nyLoad({ free: 0 }), nowMs: nyNow });
  assert.equal(g.result.replyEnglish, NOTHING_FREE.en);
});

test('dates first: something free: ask only what is missing, no price and no unit names', async () => {
  const one = { ROOMS: { '2027-12-30': { free: 0 } }, BIG_APT: { '2027-12-31': { free: 0 } } };
  const both = await runAvailabilityTool(NY, { load: nyLoad({}, one), nowMs: nyNow });
  assert.equal(both.result.datesFree, true);
  assert.equal(both.result.needGuests, true);
  assert.equal(both.result.needKitchen, true);
  assert.deepEqual(both.result.ask, { en: 'How many guests will you be, and would you like an apartment with a kitchen or without?', ka: 'რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' });
  assert.equal('replyEnglish' in both.result, false);
  assert.doesNotMatch(JSON.stringify(both.result), /GEL|Superior|Triple|Three-Bedroom|booking\.com/);
  const kitchen = await runAvailabilityTool({ ...NY, adults: 2, children: 0, kitchen: 'any' }, { load: nyLoad(), nowMs: nyNow });
  assert.deepEqual(kitchen.result.ask, { en: 'Would you like an apartment with a kitchen or without?', ka: 'სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' });
  assert.equal(kitchen.result.needKitchen, true);
  assert.equal(kitchen.result.needGuests, false);
  const guests = await runAvailabilityTool({ ...NY, kitchen: 'without', kitchenWords: 'no kitchen' }, { load: nyLoad(), nowMs: nyNow, guestTexts: ['No Kitchen please'] });
  assert.deepEqual(guests.result.ask, { en: 'How many guests will you be?', ka: 'რამდენი სტუმარი იქნებით?' });
  assert.match(guests.summary, /^dates first: something free: ask/);
});

test('minimum stay: free but too short is never "not free": the minimum and an offer to check that many nights', async () => {
  const out = await runAvailabilityTool(NY, { load: nyLoad({ minNights: 5 }), nowMs: nyNow });
  assert.deepEqual([out.result.replyEnglish, out.result.replyGeorgian], [minStayLine(5).en, minStayLine(5).ka]);
  // full check (guests and kitchen known): the same reply
  const full = await runAvailabilityTool({ ...NY, adults: 2, children: 0, kitchen: 'with', kitchenWords: 'with kitchen' }, { load: nyLoad({ minNights: 5 }), nowMs: nyNow });
  assert.equal(full.result.replyEnglish, minStayLine(5).en);
  assert.doesNotMatch(JSON.stringify(full.result.options), /not free/);
  // the minimum of the check-in night counts: 5 nights from 30 Dec is offered
  const five = await runAvailabilityTool({ checkIn: '2027-12-30', checkOut: '2028-01-04', adults: 2, children: 0, kitchen: 'with', kitchenWords: 'with kitchen' }, { load: nyLoad({ minNights: 5 }), nowMs: nyNow });
  assert.match(five.result.replyEnglish, /^Superior Apartment/);
});

test('closed to arrival or departure: "those dates aren\'t possible" only when units are free, without the reason', async () => {
  for (const nights of [{ '2028-01-02': { closedArrival: true } }, { '2028-01-04': { closedDeparture: true } }]) {
    const per = Object.fromEntries(SHARTAVA.map((c) => [c, nights]));
    const out = await runAvailabilityTool({ checkIn: '2028-01-02', checkOut: '2028-01-04' }, { load: nyLoad({}, per), nowMs: nyNow });
    assert.deepEqual([out.result.replyEnglish, out.result.replyGeorgian], [NOT_POSSIBLE.en, NOT_POSSIBLE.ka], JSON.stringify(nights));
  }
  assert.doesNotMatch(NOT_POSSIBLE.en + NOT_POSSIBLE.ka, /arrival|departure|closed|!/i);
  // 15 Dec, owner: nothing free wins, also when a closed day is involved
  for (const nights of [{ '2028-01-02': { closedArrival: true, free: 0 } }, { '2028-01-03': { free: 0 }, '2028-01-04': { closedDeparture: true } }]) {
    const per = Object.fromEntries(SHARTAVA.map((c) => [c, nights]));
    const out = await runAvailabilityTool({ checkIn: '2028-01-02', checkOut: '2028-01-04' }, { load: nyLoad({}, per), nowMs: nyNow });
    assert.equal(out.result.replyEnglish, NOTHING_FREE.en, JSON.stringify(nights));
  }
});

test('full check, nothing with the kitchen choice free but another unit is: say which is free, no fixed "nothing free"', async () => {
  const per = { ROOMS: { '2027-12-30': { free: 0 } } };
  const out = await runAvailabilityTool({ ...NY, adults: 3, children: 0, kitchen: 'without', kitchenWords: 'no kitchen' }, { load: nyLoad({}, per), nowMs: nyNow });
  assert.equal('replyEnglish' in out.result, false);
  assert.deepEqual(out.result.otherFree, ['Three-Bedroom Deluxe Apartment', 'Superior Apartment']);
  const none = await runAvailabilityTool({ ...NY, adults: 3, children: 0, kitchen: 'without', kitchenWords: 'no kitchen' }, { load: nyLoad({ free: 0 }), nowMs: nyNow });
  assert.equal(none.result.replyEnglish, NOTHING_FREE.en);
});

test('enforceQuoteReply, nothing offered: the exact reply first, no guest or kitchen question, other answers (food) kept', async () => {
  const { result } = await runAvailabilityTool(NY, { load: nyLoad({ free: 0 }), nowMs: nyNow });
  const model = "Unfortunately an apartment with a kitchen isn't free for those dates either. Would you like me to check other dates, or an apartment with a kitchen?\n\nHow many guests will you be?\n\nWe don't serve breakfast or any meals, but there are cafés and shops nearby.";
  assert.equal(enforceQuoteReply(model, result), `${NOTHING_FREE.en}\n\nWe don't serve breakfast or any meals, but there are cafés and shops nearby.`);
  assert.equal(enforceQuoteReply('სამწუხაროდ, თავისუფალი არაფერი გვაქვს.', result), NOTHING_FREE.ka);
  assert.equal(enforceQuoteReply(NOTHING_FREE.en, result), NOTHING_FREE.en);
});

test('15 Dec Georgian lines: formal, no "!", no Latin letters', () => {
  const { FOOD_LINE, FOOD_BOOKED_LINE } = require('./replyGuards');
  for (const g of [NOTHING_FREE.ka, NOT_POSSIBLE.ka, minStayLine(5).ka, FOOD_LINE.ka, FOOD_BOOKED_LINE.ka]) {
    assert.doesNotMatch(g, /[A-Za-z!—]/, g);
    assert.doesNotMatch(g, /\bშენ|გინდა\b/, 'formal თქვენ only');
  }
});
