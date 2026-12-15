'use strict';

// Free units and the Booking.com price for a stay, for the bot's
// check_availability tool and the test endpoint. Read-only: live_rates_sync
// fills live_rates/{TYPE} every 10 minutes; settings/booking_deals holds the
// Booking.com discounts.
//
// Owner decision 2026-12-07: the bot shares the Booking.com price only and
// guests book through Booking.com. No direct price, no direct booking, no
// cash, and the bot never creates a reservation: it sends a Booking.com link
// with the dates filled in. Only the Shartava units are quoted (never the
// Freedom Square studios), chosen by kitchen and guest count (chooseUnits).

const crypto = require('node:crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_STAY_NIGHTS = 2;
const MAX_NIGHTS = 60;
const STALE_AFTER_MINUTES = 30;
// The Booking.com page per type. Only these Shartava types are ever quoted
// (never FREEDOM, VGL, XCV, Orbeliani or Abashidze, whatever booking_deals says).
const BOOKING_PAGES = {
  ROOMS: 'https://www.booking.com/hotel/ge/maxela-apartments.html',
  MAXELA: 'https://www.booking.com/hotel/ge/maxela-apartments.html',
  BIG_APT: 'https://www.booking.com/hotel/ge/maxela-apartments.html',
};
const NEVER_QUOTE_LABEL = /orbeliani|abashidze|vgl|xcv|freedom/i;
// Beds and guests per unit, shown after the label in the price reply. Same
// facts as the knowledge base's unit types (knowledgeBase SEED.unitTypes).
const UNIT_FACTS = {
  ROOMS: { kitchen: false, en: '1 double bed, 1 single bed, 1 sofa bed, up to 4 guests', ka: '1 ორადგილიანი საწოლი, 1 ერთადგილიანი საწოლი, 1 გასაშლელი დივანი, 4 სტუმრამდე' },
  MAXELA: { kitchen: true, en: '2 double beds, 2 sofas, up to 6 guests', ka: '2 ორადგილიანი საწოლი, 2 დივანი, 6 სტუმრამდე' },
  BIG_APT: { kitchen: true, en: '3 bedrooms, 4 double beds, 3 sofa beds, up to 11 guests plus 1 baby', ka: '3 საძინებელი, 4 ორადგილიანი საწოლი, 3 გასაშლელი დივანი, 11 სტუმრამდე და 1 ჩვილი' },
};
const KITCHEN_CHOICES = ['with', 'without', 'any'];

const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : fallback);
/** Whole GEL, half up (172.5 -> 173). toFixed first so 172.4999999 from float math counts as 172.5. */
const roundGel = (x) => Math.floor(Number(x.toFixed(6)) + 0.5);
const labelOf = (code, t) => String(t?.label || t?.label_en || code);

/** Firestore Timestamp, Date, millis or ISO string -> ISO string, or null. */
function toIso(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Each date from checkIn up to the day before checkOut. */
function stayNightDates(checkIn, checkOut) {
  const n = daysBetween(checkIn, checkOut);
  return Array.from({ length: Math.max(0, n) }, (_, i) => addDays(checkIn, i));
}

/** Booking.com link with the stay filled in, or null for a type without a page. */
function bookingLink(code, { checkIn, checkOut, adults, children = 0 }) {
  const page = BOOKING_PAGES[code];
  if (!page) return null;
  return `${page}?checkin=${checkIn}&checkout=${checkOut}&group_adults=${adults}&no_rooms=1${children > 0 ? `&group_children=${children}` : ''}`;
}

/**
 * Booking.com price for the whole stay, from the nightly rates:
 *   base = sum over the nights of (rateGel + extra_guest_fee_gel x (guests - 1))
 *   low (Booking member price, in the app) = base x (1 - genius_pct/100) x (1 - best_deal/100),
 *     best_deal = the largest of mobile_pct, listing_deal_pct, and last_minute.pct
 *     when days until check-in <= last_minute.max_days_before
 *   high (regular price, not logged in) = base x (1 - listing_deal_pct/100)
 * both rounded to a whole GEL, half up. `type` = booking_deals.types[CODE].
 */
function bookingPrices({ nightRates, guests, daysBefore }, type = {}, deals = {}) {
  const lastMinute = deals.last_minute || {};
  const lastMinutePct = daysBefore <= num(lastMinute.max_days_before, -1) ? num(lastMinute.pct) : 0;
  const extra = num(type.extra_guest_fee_gel) * Math.max(0, guests - 1);
  const total = nightRates.reduce((sum, r) => sum + num(r) + extra, 0);
  const bestDeal = Math.max(num(deals.mobile_pct), num(type.listing_deal_pct), lastMinutePct);
  return {
    low: roundGel(total * (1 - num(deals.genius_pct) / 100) * (1 - bestDeal / 100)),
    high: roundGel(total * (1 - num(type.listing_deal_pct) / 100)),
  };
}

/** Problem with the request itself, or null. */
function queryError({ checkIn, checkOut, adults, children, today }) {
  if (!isYmd(checkIn) || !isYmd(checkOut)) return 'dates must be YYYY-MM-DD';
  if (daysBetween(checkIn, checkOut) < 1) return 'checkOut must be after checkIn';
  if (daysBetween(checkIn, checkOut) > MAX_NIGHTS) return `stays longer than ${MAX_NIGHTS} nights are not checked`;
  if (isYmd(today) && daysBetween(today, checkIn) < 0) return 'checkIn is in the past';
  if (!Number.isInteger(adults) || adults < 1) return 'adults must be 1 or more';
  if (!Number.isInteger(children) || children < 0) return 'children must be 0 or more';
  return null;
}

/**
 * One result per quotable type (booking_deals.types[CODE].quote === true and a
 * known Booking.com page, so Shartava only):
 * { code, label, kitchen, maxGuests, minNights, available, reason, unitsFree, nights,
 *   bookingLowGel, bookingHighGel, bookingLink, dataUpdatedAt }.
 * Prices are for the whole stay (bookingPrices). A baby is not a guest: pass
 * only adults and children.
 * reason: null when available, else 'too_many_guests', 'missing_night',
 * 'no_price', 'not_free', 'closed', 'closed_arrival', 'closed_departure', 'min_stay'.
 * `rates` = { CODE: live_rates doc }, `deals` = settings/booking_deals.
 */
function quoteStay({ checkIn, checkOut, adults, children = 0, today, ignoreMinStay = false }, { rates = {}, deals = {} } = {}) {
  const error = queryError({ checkIn, checkOut, adults, children, today });
  if (error) return { ok: false, error, types: [] };
  const nights = stayNightDates(checkIn, checkOut);
  const guests = adults + children;
  const daysBefore = isYmd(today) ? daysBetween(today, checkIn) : Infinity;

  const types = Object.entries(deals.types || {})
    .filter(([code, t]) => t && t.quote === true && BOOKING_PAGES[code] && !NEVER_QUOTE_LABEL.test(labelOf(code, t)))
    .map(([code, t]) => {
      const doc = rates[code] || {};
      const byDate = doc.nights || {};
      const maxGuests = num(t.max_guests, Infinity);
      const night = nights.map((d) => byDate[d]);
      const minNights = Math.max(MIN_STAY_NIGHTS, num(night[0]?.minNights));
      const base = {
        code, label: labelOf(code, t), kitchen: UNIT_FACTS[code]?.kitchen ?? null, maxGuests: Number.isFinite(maxGuests) ? maxGuests : null, minNights,
        available: false, reason: null, unitsFree: 0, nights: nights.length,
        bookingLowGel: null, bookingHighGel: null, bookingLink: null, dataUpdatedAt: toIso(doc.updatedAt),
      };
      let reason = null;
      if (guests > maxGuests) reason = 'too_many_guests';
      else if (night.some((n) => !n)) reason = 'missing_night';
      else if (night.some((n) => n.closed === true)) reason = 'closed';
      else if (night.some((n) => num(n.free) < 1)) reason = 'not_free';
      else if (night[0].closedArrival === true) reason = 'closed_arrival';
      else if (byDate[checkOut]?.closedDeparture === true) reason = 'closed_departure';
      else if (!ignoreMinStay && nights.length < minNights) reason = 'min_stay';
      else if (night.some((n) => !(num(n.rateGel) > 0))) reason = 'no_price';
      if (reason) return { ...base, reason, unitsFree: reason === 'too_many_guests' || night.some((n) => !n) ? 0 : Math.min(...night.map((n) => num(n.free))) };

      const price = bookingPrices({ nightRates: night.map((n) => n.rateGel), guests, daysBefore }, t, deals);
      return {
        ...base,
        available: true,
        unitsFree: Math.min(...night.map((n) => num(n.free))),
        bookingLowGel: price.low,
        bookingHighGel: price.high,
        bookingLink: bookingLink(code, { checkIn, checkOut, adults, children }),
      };
    });
  return { ok: true, types };
}

/** Minutes since the oldest dataUpdatedAt among `types` (Infinity when one is missing). */
function dataAgeMinutes(types, nowMs) {
  if (!types.length) return Infinity;
  const oldest = Math.min(...types.map((t) => (t.dataUpdatedAt ? Date.parse(t.dataUpdatedAt) : -Infinity)));
  return Number.isFinite(oldest) ? Math.max(0, (nowMs - oldest) / 60000) : Infinity;
}

/**
 * The units to offer, by the guest's kitchen choice (owner, 7 Dec):
 *   without: the Triple Room (no kitchen); when the guests don't fit it,
 *     roomWithoutKitchenFits = its maximum and the bot asks whether an
 *     apartment with a kitchen works;
 *   with: the Superior Apartment up to its maximum (6), else the
 *     Three-Bedroom Deluxe Apartment;
 *   any (it doesn't matter): every unit, so the ones that fit and are free.
 * Returns { types, roomWithoutKitchenFits }.
 */
function chooseUnits(types, kitchen, guests) {
  const by = Object.fromEntries(types.map((t) => [t.code, t]));
  if (kitchen === 'without') {
    const room = by.ROOMS;
    return { types: room ? [room] : [], roomWithoutKitchenFits: room?.reason === 'too_many_guests' ? room.maxGuests : null };
  }
  if (kitchen === 'with') {
    const superior = by.MAXELA;
    const pick = superior && guests <= num(superior.maxGuests, 6) ? superior : by.BIG_APT;
    return { types: pick ? [pick] : [], roomWithoutKitchenFits: null };
  }
  return { types, roomWithoutKitchenFits: null };
}

/**
 * The reply for the free units, built here so no unit is left out and every
 * price is exactly the computed one: one block per available unit, label in
 * English (also in Georgian) with its beds and guests. '' when nothing is free.
 */
function quoteReply(types, lang) {
  return types.filter((t) => t.available).map((t) => {
    const facts = UNIT_FACTS[t.code]?.[lang === 'ka' ? 'ka' : 'en'];
    const name = facts ? `${t.label} (${facts})` : t.label;
    return lang === 'ka'
      ? `${name}, ${t.nights} ღამე\nBooking.com-ზე: დაახლოებით ${t.bookingLowGel}–${t.bookingHighGel} ლარი (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში)`
      : `${name}, ${t.nights} nights\nOn Booking.com: about ${t.bookingLowGel}–${t.bookingHighGel} GEL (the lower price is for Booking members, in the app)`;
  }).join('\n\n');
}

/**
 * The reply when the live data is older than 30 minutes (owner, 8 Dec): no
 * price and no word on whether it is free, only the unit(s) that fit and the
 * Booking.com link with the dates filled in, where the guest sees the current
 * price. `fits` = the units that fit the guests, each with its bookingLink.
 */
function linkOnlyReply(fits, lang) {
  const ka = lang === 'ka';
  const name = (t) => {
    const facts = UNIT_FACTS[t.code]?.[ka ? 'ka' : 'en'];
    return facts ? `${t.label} (${facts})` : t.label;
  };
  const links = [...new Set(fits.map((t) => t.bookingLink))];
  const where = links.join(' ');
  if (fits.length === 1) {
    const [t] = fits;
    return ka
      ? `${name(t)} თქვენს მოთხოვნას შეესაბამება.\nმიმდინარე ფასის ნახვა და დაჯავშნა შეგიძლიათ Booking.com-ზე: ${where}\nგთხოვთ, იქ აირჩიოთ „${t.label}“.`
      : `${name(t)} fits your stay.\nYou can see the current price and book it on Booking.com here: ${where}\nPlease choose "${t.label}" there.`;
  }
  return ka
    ? `თქვენს მოთხოვნას შეესაბამება:\n${fits.map(name).join('\n')}\nმიმდინარე ფასების ნახვა და დაჯავშნა შეგიძლიათ Booking.com-ზე: ${where}\nგთხოვთ, იქ აირჩიოთ ერთ-ერთი.`
    : `These units fit your stay:\n${fits.map(name).join('\n')}\nYou can see the current prices and book on Booking.com here: ${where}\nPlease choose one of them there.`;
}

const PRICE_LINE = { ka: /Booking\.com-ზე: დაახლოებით/, en: /On Booking\.com: about/i };
const KA_LETTERS = /[Ⴀ-ჿ]/;
// A paragraph of the model's own link-only reply (stale data): the link, a unit
// name, or the "fits / current price" wording.
const LINK_ONLY_PARA = /booking\.com\/hotel\/|fits? your stay|current prices?|შეესაბამება|მიმდინარე ფას/i;
// The model's own "nothing free / minimum stay / not possible" wording, and the guest or kitchen questions.
const NONE_PARA = /nothing (?:is )?(?:free|available)|isn't (?:free|available)|not (?:free|available)|no (?:units?|rooms?|apartments?) (?:is |are )?(?:free|available)|minimum stay|aren't possible|not possible|other dates|თავისუფალი .{0,20}არ|მინიმალური|სხვა თარიღ|ვერ მოხერხდება/i;
const ASK_PARA = /how many guests|kitchen or without|რამდენი სტუმარი|სამზარეულოთი/i;

/**
 * Code guard for the price reply: when the model's reply quotes prices (it has
 * the "On Booking.com: about" or "Booking.com-ზე: დაახლოებით" line), the
 * tool's own reply in that language goes first, so no free unit is left out
 * and every price is exact. The model's other paragraphs (its answer to
 * anything else the guest asked) follow it, so no question is dropped; its
 * price blocks and a lead-in ending in ":" are left out. `quote` = the last
 * tool result with a ready-made reply, or null. Any other reply is returned
 * unchanged. With stale data (quote.stale) the same is done for the link-only
 * reply: when the model's reply has the link, a unit name or the "fits /
 * current price" wording, the tool's link-only reply goes first.
 */
function enforceQuoteReply(text, quote) {
  if (!quote?.replyEnglish) return text;
  const labels = (quote.options || []).map((o) => o.label).filter(Boolean);
  if (quote.noneFree) {
    // Nothing can be offered (owner, 15 Dec): the exact reply first, always; the model's own
    // availability wording, unit names and guest or kitchen questions are left out, other answers kept.
    const paras = String(text).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const isOwn = (para) => NONE_PARA.test(para) || ASK_PARA.test(para) || labels.some((l) => para.includes(l)) || /:\s*$/.test(para);
    const built = KA_LETTERS.test(paras.filter(isOwn).join(' ') || paras.join(' ')) ? quote.replyGeorgian : quote.replyEnglish;
    return [built, ...paras.filter((para) => !isOwn(para))].join('\n\n');
  }
  if (quote.stale) {
    const paras = String(text).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const isLinkPara = (para) => LINK_ONLY_PARA.test(para) || labels.some((l) => para.includes(l));
    const own = paras.filter(isLinkPara);
    if (!own.length) return text;
    const built = KA_LETTERS.test(own.join(' ')) ? quote.replyGeorgian : quote.replyEnglish;
    return [built, ...paras.filter((para) => !isLinkPara(para) && !/:\s*$/.test(para))].join('\n\n');
  }
  const lang = PRICE_LINE.ka.test(text) ? 'ka' : PRICE_LINE.en.test(text) ? 'en' : null;
  if (!lang) return text;
  const built = lang === 'ka' ? quote.replyGeorgian : quote.replyEnglish;
  const isPriceBlock = (para) => PRICE_LINE.ka.test(para) || PRICE_LINE.en.test(para)
    || labels.some((l) => para.startsWith(l));
  const rest = String(text).split(/\n\s*\n/).map((x) => x.trim())
    .filter((para) => para && !isPriceBlock(para) && !/:\s*$/.test(para));
  return [built, ...rest].join('\n\n');
}

// quoteStay gives these only when every night is free: a closed day alone blocks the stay.
const CLOSED_DAY = ['closed_arrival', 'closed_departure'];
const unavailableOption = (t) => {
  if (t.reason === 'too_many_guests') return { label: t.label, available: false, reason: 'too many guests for this unit', maxGuests: t.maxGuests };
  if (t.reason === 'min_stay') return { label: t.label, available: false, reason: 'minimum stay not met', minNights: t.minNights };
  if (CLOSED_DAY.includes(t.reason)) return { label: t.label, available: false, reason: 'dates not possible' };
  return { label: t.label, available: false, reason: 'not free' };
};

// When nothing can be offered (owner, 15 Dec): the exact reply, built here.
const NOTHING_FREE = { en: 'Unfortunately nothing is free for those dates. Would you like me to check other dates?', ka: 'სამწუხაროდ, ამ თარიღებზე თავისუფალი ნომერი არ გვაქვს. გსურთ, სხვა თარიღები შევამოწმო?' };
const DATES_NOT_POSSIBLE = { en: "Sorry, those dates aren't possible. Would you like me to check other dates?", ka: 'სამწუხაროდ, ამ თარიღებზე დაჯავშნა ვერ მოხერხდება. გსურთ, სხვა თარიღები შევამოწმო?' };
const minStayReply = (n) => ({ en: `For those dates the minimum stay is ${n} nights. Would you like me to check a stay of ${n} nights?`, ka: `ამ თარიღებზე მინიმალური ყოფნა ${n} ღამეა. გსურთ, ${n} ღამეზე შევამოწმო?` });

/**
 * The reply when none of `types` can be offered, or null (something is free, or
 * every unit is too small: that keeps its own wording). In this order: units
 * free but the stay shorter than the check-in night's minimum: the minimum and
 * an offer to check that many nights (never "not free"); units free but a day
 * closed to arrival or departure: "those dates aren't possible" (no reason
 * given); else nothing free (also when a closed day is involved, owner 15 Dec).
 * Returns { kind, en, ka }.
 */
function noneFreeReply(types) {
  if (!types.length || types.some((t) => t.available)) return null;
  const fit = types.filter((t) => t.reason !== 'too_many_guests');
  if (!fit.length) return null;
  const short = fit.filter((t) => t.reason === 'min_stay');
  if (short.length) return { kind: 'min_stay', ...minStayReply(Math.min(...short.map((t) => t.minNights))) };
  if (fit.some((t) => CLOSED_DAY.includes(t.reason))) return { kind: 'dates_not_possible', ...DATES_NOT_POSSIBLE };
  return { kind: 'nothing_free', ...NOTHING_FREE };
}

const noneFreeResult = (none, extra = {}) => ({
  ok: true,
  available: false,
  noneFree: none.kind,
  replyEnglish: none.en,
  replyGeorgian: none.ka,
  ...extra,
  note: 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it. Ask nothing about guests or the kitchen and name no unit. Answer any other question the guest asked after a blank line.',
});

/**
 * Stale data (older than 30 minutes, or a type's data missing): no price and
 * nothing about free units, only the units that fit the guests (kitchen and
 * guest count, the fixed 2-night minimum) and the ready-made link-only reply.
 */
function staleToolResult(chosen, kitchen, stay) {
  const nights = chosen[0]?.nights ?? 0;
  const fits = chosen.filter((t) => t.reason !== 'too_many_guests')
    .map((t) => ({ ...t, bookingLink: stay ? bookingLink(t.code, stay) : null }))
    .sort((a, b) => num(a.maxGuests, Infinity) - num(b.maxGuests, Infinity));
  const base = { ok: true, stale: true, kitchen };
  if (!fits.length) return { ...base, options: chosen.map(unavailableOption) };
  if (nights < MIN_STAY_NIGHTS) {
    return { ...base, options: fits.map((t) => ({ label: t.label, available: false, reason: 'minimum stay not met', minNights: MIN_STAY_NIGHTS })) };
  }
  if (fits.some((t) => !t.bookingLink)) return { ...base, options: fits.map((t) => ({ label: t.label, fits: true })) };
  return {
    ...base,
    replyEnglish: linkOnlyReply(fits, 'en'),
    replyGeorgian: linkOnlyReply(fits, 'ka'),
    options: fits.map((t) => ({ label: t.label, fits: true, bookingLink: t.bookingLink })),
    note: 'Live prices cannot be shown right now. Send replyEnglish (replyGeorgian when replying in Georgian) exactly: it names the unit that fits and gives the Booking.com link with the dates filled in, where the guest sees the current price. Give no price and do not say whether it is free.',
  };
}

/**
 * What the bot's tool gets back. Unavailable types keep only their reason.
 * Stale data (older than 30 minutes, or a type's data missing) gives no price
 * and nothing about free units: staleToolResult. No quotable type at all (no
 * settings/booking_deals) is { ok: false }. `stay` = { checkIn, checkOut,
 * adults, children } for the link in the stale reply.
 */
function toolResult(result, nowMs, { kitchen = 'any', guests = 0, stay = null } = {}) {
  if (!result.ok) return { ok: false, error: result.error };
  if (!result.types.length) return { ok: false, error: 'no units to check (settings/booking_deals missing)' };
  const stale = dataAgeMinutes(result.types, nowMs) > STALE_AFTER_MINUTES;
  const chosen = chooseUnits(result.types, kitchen, guests);
  if (chosen.roomWithoutKitchenFits) {
    return { ok: true, stale, kitchen, roomWithoutKitchenFits: chosen.roomWithoutKitchenFits, note: 'The room without a kitchen is too small for this many guests: say so and ask whether an apartment with a kitchen works.' };
  }
  if (stale) return staleToolResult(chosen.types, kitchen, stay);
  const anyFree = chosen.types.some((t) => t.available);
  if (!anyFree) {
    const options = chosen.types.map(unavailableOption);
    // Nothing with their kitchen choice is free but another unit that fits is: the model says which (no fixed "nothing free").
    const otherFree = result.types.filter((t) => t.available && !chosen.types.includes(t)).map((t) => t.label);
    if (otherFree.length) {
      return { ok: true, stale: false, kitchen, available: false, otherFree, options, note: 'Nothing with the guest\'s kitchen choice is free for those dates, but the units in otherFree are: say which is free and ask whether it would work. Give no price yet.' };
    }
    const none = noneFreeReply(chosen.types);
    if (none) return noneFreeResult(none, { stale: false, kitchen, options });
  }
  return {
    ok: true,
    stale: false,
    kitchen,
    ...(anyFree ? { replyEnglish: quoteReply(chosen.types, 'en'), replyGeorgian: quoteReply(chosen.types, 'ka') } : {}),
    options: chosen.types.map((t) => (t.available
      ? { label: t.label, available: true, nights: t.nights, bookingLowGel: t.bookingLowGel, bookingHighGel: t.bookingHighGel, bookingLink: t.bookingLink }
      : unavailableOption(t))),
  };
}

/** Reads settings/booking_deals and live_rates/{CODE} for every quotable type (read-only). */
async function loadAvailabilityData(db) {
  const dealsSnap = await db.doc('settings/booking_deals').get();
  const deals = dealsSnap.exists ? dealsSnap.data() : {};
  const codes = Object.keys(deals.types || {}).filter((c) => deals.types[c]?.quote === true && BOOKING_PAGES[c]);
  const snaps = await Promise.all(codes.map((c) => db.doc(`live_rates/${c}`).get()));
  const rates = {};
  snaps.forEach((s, i) => { if (s.exists) rates[codes[i]] = s.data(); });
  return { rates, deals };
}

/** Today's date in Tbilisi (UTC+4, no DST). */
function tbilisiToday(nowMs = Date.now()) {
  return new Date(nowMs + 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// The bot's tool. Fixed text: changing it changes the cached prompt prefix.
const CHECK_AVAILABILITY_TOOL = {
  name: 'check_availability',
  description: 'Free units, the Booking.com price for the whole stay and a Booking.com link, from live data. New stays only. Call it as soon as the dates are known; leave out adults, kitchen and kitchenWords until the guest has said them.',
  input_schema: {
    type: 'object',
    properties: {
      checkIn: { type: 'string', description: 'Check-in date, YYYY-MM-DD' },
      checkOut: { type: 'string', description: 'Checkout date, YYYY-MM-DD' },
      adults: { type: 'integer', description: 'Number of adults, 1 or more; leave out until the guest said it.' },
      children: { type: 'integer', description: 'Number of children, 0 if none (babies not counted).' },
      kitchen: { type: 'string', enum: KITCHEN_CHOICES, description: 'with, without, or any (the guest said it does not matter).' },
      kitchenWords: { type: 'string', description: 'The guest\'s own words for the kitchen choice, copied exactly; empty if not said.' },
    },
    required: ['checkIn', 'checkOut'],
  },
};

const normText = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
// Words that only name a room or apartment do not answer the kitchen question.
const NOT_A_KITCHEN_ANSWER = /^(?:(?:a|an|the|do|you|have|for|free|room|rooms|apartment|apartments|flat|place|unit|ოთახი|ბინა|\d+|people|persons?|guests?)[\s,.?!]*)+$/i;
const ASK = {
  both: { en: 'How many guests will you be, and would you like an apartment with a kitchen or without?', ka: 'რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' },
  guests: { en: 'How many guests will you be?', ka: 'რამდენი სტუმარი იქნებით?' },
  kitchen: { en: 'Would you like an apartment with a kitchen or without?', ka: 'სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' },
};

/**
 * The first check (owner, 15 Dec): the guest gave the dates but not the number
 * of guests or the kitchen choice. Every quotable unit is checked for the dates
 * alone (1 guest, any kitchen). Nothing can be offered: the exact reply (nothing
 * free, the minimum stay, dates not possible), and nothing is asked. Something
 * free: only the missing questions (ask), no price and no unit. Stale data: only
 * the questions (the full check then gives the link-only reply).
 */
async function datesFirst(query, { load, nowMs, needGuests, needKitchen, kitchenWhy }) {
  const missing = needGuests && needKitchen ? 'both' : needGuests ? 'guests' : 'kitchen';
  const askResult = (lead) => ({
    ok: true, ...(lead === 'free' ? { datesFree: true } : {}), needGuests, needKitchen, ask: ASK[missing],
    note: `${lead === 'free' ? 'Something is free for those dates. ' : ''}Give no price and name no unit yet. Ask only: ${ASK[missing].en} (Georgian: ${ASK[missing].ka}), and answer any other question the guest asked in the same message.`,
  });
  const missingText = `${needGuests ? 'guests' : ''}${needGuests && needKitchen ? ' and ' : ''}${needKitchen ? `kitchen${kitchenWhy && kitchenWhy !== 'no words' ? ` (${kitchenWhy})` : ''}` : ''} missing`;
  try {
    const raw = quoteStay({ ...query, adults: 1, children: 0 }, await load());
    if (!raw.ok) return { query, result: { ok: false, error: raw.error }, summary: `dates first: error: ${raw.error}`, staleMinutes: null };
    if (!raw.types.length) return { query, result: { ok: false, error: 'no units to check (settings/booking_deals missing)' }, summary: 'dates first: no units to check', staleMinutes: null };
    const age = dataAgeMinutes(raw.types, nowMs);
    if (age > STALE_AFTER_MINUTES) {
      const staleMinutes = Number.isFinite(age) ? Math.round(age) : -1;
      return { query, result: askResult('stale'), summary: `dates first: stale data (${staleMinutes < 0 ? 'missing' : `${staleMinutes} min old`}), ${missingText}: ask`, staleMinutes };
    }
    const none = noneFreeReply(raw.types);
    if (none) return { query, result: noneFreeResult(none), summary: `dates first: ${none.kind.replace(/_/g, ' ')}${none.kind === 'min_stay' ? ` (${raw.types.find((t) => t.reason === 'min_stay')?.minNights} nights)` : ''}`, staleMinutes: null };
    return { query, result: askResult('free'), summary: `dates first: something free: ask (${missingText})`, staleMinutes: null };
  } catch (err) {
    return { query, result: { ok: false, error: 'availability data could not be read' }, summary: `dates first: load failed: ${err?.message || err}`, staleMinutes: null };
  }
}

/**
 * Runs one check_availability call for the bot: loads the data, checks, and
 * returns { query, result (what the model sees), summary (one line for the logs) }.
 * The kitchen choice must come from the guest: when kitchenWords is empty, or
 * not found in `guestTexts` (the guest's messages, when given), no price is
 * given and the model is told to ask (needKitchen).
 * staleMinutes: the data's age when the result is stale, else null (the
 * caller alerts the owner, at most once an hour).
 * Never throws: an error gives the model { ok: false } and it escalates.
 */
async function runAvailabilityTool(input, { load, nowMs = Date.now(), guestTexts = null }) {
  const query = {
    checkIn: String(input?.checkIn || ''),
    checkOut: String(input?.checkOut || ''),
    adults: Number(input?.adults),
    children: input?.children === undefined ? 0 : Number(input?.children),
    kitchen: KITCHEN_CHOICES.includes(input?.kitchen) ? input.kitchen : 'any',
    today: tbilisiToday(nowMs),
  };
  const words = normText(input?.kitchenWords);
  const why = !words ? 'no words'
    : NOT_A_KITCHEN_ANSWER.test(words) ? `"${words}" is not a kitchen answer`
      : Array.isArray(guestTexts) && !guestTexts.some((t) => normText(t).includes(words)) ? `"${words}" not in their messages` : null;
  const needGuests = !(Number.isInteger(query.adults) && query.adults >= 1);
  if (why || needGuests) return datesFirst(query, { load, nowMs, needGuests, needKitchen: !!why, kitchenWhy: why });
  try {
    const raw = quoteStay(query, await load());
    const stay = { checkIn: query.checkIn, checkOut: query.checkOut, adults: query.adults, children: query.children };
    const result = toolResult(raw, nowMs, { kitchen: query.kitchen, guests: query.adults + query.children, stay });
    const age = raw.ok ? dataAgeMinutes(raw.types, nowMs) : null;
    const staleMinutes = result.stale ? (Number.isFinite(age) ? Math.round(age) : -1) : null;
    const optionText = (o) => `${o.label}: ${o.available ? `${o.bookingLowGel}-${o.bookingHighGel}` : o.fits ? 'fits, link only' : o.reason}`;
    const summary = !result.ok ? `error: ${result.error}`
      : `${result.stale ? `stale data (${staleMinutes < 0 ? 'missing' : `${staleMinutes} min old`}), no price: ` : ''}${result.roomWithoutKitchenFits ? `kitchen without: room fits only ${result.roomWithoutKitchenFits}`
        : `kitchen ${query.kitchen} ("${words}"): ${(result.options || []).map(optionText).join('; ')}`}`;
    return { query, result, summary, staleMinutes };
  } catch (err) {
    return { query, result: { ok: false, error: 'availability data could not be read' }, summary: `load failed: ${err?.message || err}`, staleMinutes: null };
  }
}

const sameToken = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Test endpoint (GET .../whatsappWebhook/availability?token=...&checkIn=...&checkOut=...&adults=2&children=0&kitchen=any):
 * quoteStay() as JSON, plus what the bot's tool would see.
 * `expected` is the AVAILABILITY_TEST_TOKEN secret; without it nothing is served.
 * Returns { status, body }.
 */
async function availabilityEndpoint(params, { token, expected, load, nowMs = Date.now() }) {
  if (!expected || !sameToken(token, expected)) return { status: 403, body: { error: 'forbidden' } };
  const query = {
    checkIn: String(params.checkIn || ''),
    checkOut: String(params.checkOut || ''),
    adults: Number(params.adults || 2),
    children: Number(params.children || 0),
    kitchen: KITCHEN_CHOICES.includes(params.kitchen) ? params.kitchen : 'any',
    today: tbilisiToday(nowMs),
  };
  try {
    const result = quoteStay(query, await load());
    if (!result.ok) return { status: 400, body: { query, error: result.error } };
    return {
      status: 200,
      body: { query, dataAgeMinutes: Math.round(dataAgeMinutes(result.types, nowMs)), types: result.types, botSees: toolResult(result, nowMs, { kitchen: query.kitchen, guests: query.adults + query.children, stay: query }) },
    };
  } catch (err) {
    return { status: 500, body: { query, error: `could not read availability data: ${err?.message || err}` } };
  }
}

module.exports = {
  STALE_AFTER_MINUTES,
  BOOKING_PAGES,
  UNIT_FACTS,
  CHECK_AVAILABILITY_TOOL,
  bookingPrices,
  chooseUnits,
  stayNightDates,
  bookingLink,
  quoteStay,
  quoteReply,
  linkOnlyReply,
  enforceQuoteReply,
  roundGel,
  dataAgeMinutes,
  toolResult,
  loadAvailabilityData,
  runAvailabilityTool,
  availabilityEndpoint,
  tbilisiToday,
};
