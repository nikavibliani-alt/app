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
const MIN_STAY_VALID_MINUTES = 48 * 60;
const MAX_OTHER_STAYS = 6;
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
// The price is "about": the number of guests is worth a question only when a full unit costs over 5% more than one guest.
const GUESTS_MATTER_SHARE = 0.05;
// Prices and links before the guest said how many they are.
const ASSUMED_GUESTS = 2;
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
        available: false, reason: null, unitsFree: 0, nights: nights.length, guestsMatter: false,
        bookingLowGel: null, bookingHighGel: null, bookingLink: null, dataUpdatedAt: toIso(doc.updatedAt),
      };
      let reason = null;
      if (guests > maxGuests) reason = 'too_many_guests';
      else if (night.some((n) => n && n.closed === true)) reason = 'closed';
      else if (night.some((n) => n && num(n.free) < 1)) reason = 'not_free';
      else if (night.some((n) => !n)) reason = 'missing_night';
      else if (night[0].closedArrival === true) reason = 'closed_arrival';
      else if (byDate[checkOut]?.closedDeparture === true) reason = 'closed_departure';
      else if (!ignoreMinStay && nights.length < minNights) reason = 'min_stay';
      else if (night.some((n) => !(num(n.rateGel) > 0))) reason = 'no_price';
      if (reason) return { ...base, reason, unitsFree: reason === 'too_many_guests' || night.some((n) => !n) ? 0 : Math.min(...night.map((n) => num(n.free))) };

      const price = bookingPrices({ nightRates: night.map((n) => n.rateGel), guests, daysBefore }, t, deals);
      return {
        ...base,
        available: true,
        guestsMatter: num(t.extra_guest_fee_gel) * ((Number.isFinite(maxGuests) ? maxGuests : 1) - 1) * nights.length > GUESTS_MATTER_SHARE * night.reduce((sum, n) => sum + num(n.rateGel), 0),
        unitsFree: Math.min(...night.map((n) => num(n.free))),
        bookingLowGel: price.low,
        bookingHighGel: price.high,
        bookingLink: bookingLink(code, { checkIn, checkOut, adults, children }),
      };
    });
  return { ok: true, types };
}

/**
 * Can a guest check in on `day` and stay at least the minimum (2 nights, or the
 * day's own minNights)? `nights` = one category's live_rates nights. true, false,
 * or null when a night that decides it has no data. arrivalClosed false: a free
 * day that is only closed to arrival counts too.
 */
function canStart(nights, day, { arrivalClosed = true } = {}) {
  const first = nights?.[day];
  if (!first) return null;
  if (arrivalClosed && first.closedArrival === true) return false;
  const min = Math.max(MIN_STAY_NIGHTS, num(first.minNights));
  for (let n = 0; n <= MAX_NIGHTS; n += 1) {
    const night = nights[addDays(day, n)];
    if (n >= min && night?.closedDeparture !== true) return true; // checkout on this day
    if (!night) return null;
    if (night.closed === true || num(night.free) < 1) return false;
  }
  return false;
}

/** The first day from `from` on that any of the categories can start on, or null when the data ends (or is missing) before one is found. */
function firstFreeDay(from, categories) {
  if (!categories.length) return null;
  for (let day = from; ; day = addDays(day, 1)) {
    const can = categories.map((nights) => canStart(nights, day));
    if (can.includes(true)) return day;
    if (can.includes(null)) return null;
  }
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
 * English (also in Georgian) with its beds and guests, and with or without a
 * kitchen when the guest has not chosen. '' when nothing is free.
 */
const factsWithKitchen = (code, lang) => {
  const f = UNIT_FACTS[code];
  if (!f) return '';
  return lang === 'ka' ? `${f.kitchen ? 'სამზარეულოთი' : 'სამზარეულოს გარეშე'}, ${f.ka}` : `${f.kitchen ? 'with a kitchen' : 'no kitchen'}, ${f.en}`;
};

function quoteReply(types, lang, { withKitchen = false } = {}) {
  return types.filter((t) => t.available).map((t) => {
    const facts = withKitchen ? factsWithKitchen(t.code, lang) : UNIT_FACTS[t.code]?.[lang === 'ka' ? 'ka' : 'en'];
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
const NONE_PARA = /nothing (?:is )?(?:free|available)|isn't (?:free|available)|not (?:free|available)|no (?:units?|rooms?|apartments?) (?:is |are )?(?:free|available)|fully booked|minimum stay|can't host|aren't possible|not possible|other dates|თავისუფალი .{0,20}არ|მინიმალური|მინიმუმ|დაკავებულია|ვერ გიმასპინძლებთ|სხვა თარიღ|ვერ მოხერხდება/i;
// ... only about the stay: "private parking isn't available" answers something else.
const STAY_WORDS = /\b(?:dates?|rooms?|apartments?|units?|nights?|stay|booked|free)\b|თავისუფალ|თარიღ|ნომერ|ბინ|ღამ/i;
const saysNone = (para) => NONE_PARA.test(para) && STAY_WORDS.test(para);
const ASK_PARA = /how many (?:guests|people)|kitchen or without|with(?: a kitchen)? or without|რამდენი სტუმარი|რამდენი ადამიანი|სამზარეულოთი/i;

// The model's own question for the dates, and for the name on a booking.
const DATES_Q = /\bwhich (?:exact )?dates?\b|\bwhat dates?\b|\bwhich (?:day|night)\b|check-in and check-?out\?|რომელ (?:თარიღ|დღე|რიცხვ)|ზუსტი თარიღ/i;
const DATES_TALK = /\bdates?\b|fully booked|დაკავებულ|თარიღ|(?:შესვლის|გასვლის)(?: და [ა-ჰ]+)? დღ/i;
const NAME_PARA = /(?:full )?name on (?:your|the) booking|ჯავშანზე მითითებული/i;

/**
 * Code guard for the price reply: when the model's reply quotes prices (it has
 * the "On Booking.com: about" or "Booking.com-ზე: დაახლოებით" line), names a unit
 * or asks about guests or the kitchen, the tool's own reply in that language goes
 * first, so no free unit is left out and every price is exact. The model's other
 * paragraphs (its answer to anything else the guest asked) follow it, so no
 * question is dropped; its price blocks and a lead-in ending in ":" are left out.
 * `quote` = the last tool result with a ready-made reply, or null. Any other
 * reply, such as the link for a guest who wants to book, is returned unchanged.
 * quote.always (a question, or nothing can be offered; owner, 15 and 29 Dec): the
 * exact reply goes first whatever the model wrote. With stale data (quote.stale)
 * the same is done for the link-only reply: when the model's reply has the link, a
 * unit name or the "fits / current price" wording.
 */
function enforceQuoteReply(text, quote) {
  if (!quote?.replyEnglish) return text;
  const labels = (quote.options || []).map((o) => o.label).filter(Boolean);
  if (quote.always) {
    // "Fully booked until": nothing more about dates (owner, 30 Dec).
    const paras = String(text).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const isOwn = (para) => saysNone(para) || ASK_PARA.test(para) || LINK_ONLY_PARA.test(para) || DATES_Q.test(para) || (quote.kind === 'ask_dates' && NAME_PARA.test(para)) || (!!quote.until && DATES_TALK.test(para)) || labels.some((l) => para.includes(l)) || /:\s*$/.test(para);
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
  let lang = PRICE_LINE.ka.test(text) ? 'ka' : PRICE_LINE.en.test(text) ? 'en' : null;
  // No price line: the unit named without its price, or a question the answer has made needless.
  if (!lang && !/booking\.com\/hotel\//i.test(text) && (labels.some((l) => text.includes(l)) || (quote.answered && ASK_PARA.test(text)))) lang = KA_LETTERS.test(text) ? 'ka' : 'en';
  if (!lang) return text;
  const built = lang === 'ka' ? quote.replyGeorgian : quote.replyEnglish;
  const isPriceBlock = (para) => PRICE_LINE.ka.test(para) || PRICE_LINE.en.test(para)
    || labels.some((l) => (quote.answered ? para.includes(l) : para.startsWith(l))) || (!!quote.answered && (ASK_PARA.test(para) || saysNone(para)));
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
const optionOf = (t) => (t.available
  ? { label: t.label, available: true, nights: t.nights, bookingLowGel: t.bookingLowGel, bookingHighGel: t.bookingHighGel, bookingLink: t.bookingLink }
  : unavailableOption(t));

// The exact replies (owner's wording, 15 and 29 Dec).
const OTHER_DATES = { en: ' Would you like us to check other dates?', ka: ' გსურთ, სხვა თარიღები შევამოწმოთ?' };
const FULLY_BOOKED = { en: "Unfortunately we're fully booked for those dates.", ka: 'სამწუხაროდ, ამ თარიღებზე ყველა ნომერი დაკავებულია.' };
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_KA_UNTIL = ['იანვრამდე', 'თებერვლამდე', 'მარტამდე', 'აპრილამდე', 'მაისამდე', 'ივნისამდე', 'ივლისამდე', 'აგვისტომდე', 'სექტემბრამდე', 'ოქტომბრამდე', 'ნოემბრამდე', 'დეკემბრამდე'];
const MONTHS_KA_ON = ['იანვარს', 'თებერვალს', 'მარტს', 'აპრილს', 'მაისს', 'ივნისს', 'ივლისს', 'აგვისტოს', 'სექტემბერს', 'ოქტომბერს', 'ნოემბერს', 'დეკემბერს'];
const dayMonth = (ymd, months) => `${Number(ymd.slice(8, 10))} ${months[Number(ymd.slice(5, 7)) - 1]}`;
/** Every day the guest gave is booked (owner, 30 Dec): the first free day, no question after it. */
const bookedUntil = (ymd) => ({ en: `Unfortunately we're fully booked until ${dayMonth(ymd, MONTHS_EN)}.`, ka: `სამწუხაროდ, ${dayMonth(ymd, MONTHS_KA_UNTIL)} ყველა ნომერი დაკავებულია.` });
/** The guest gave several possible days: the ones the answer is about. */
const datesLine = ({ checkIn, checkOut }) => ({ en: `Check-in ${dayMonth(checkIn, MONTHS_EN)}, checkout ${dayMonth(checkOut, MONTHS_EN)}:`, ka: `შესვლა ${dayMonth(checkIn, MONTHS_KA_ON)}, გასვლა ${dayMonth(checkOut, MONTHS_KA_ON)}:` });
const DATES_NOT_POSSIBLE = { en: "Sorry, those dates aren't possible.", ka: 'სამწუხაროდ, ამ თარიღებზე დაჯავშნა ვერ მოხერხდება.' };
const minStayReply = (n) => ({ en: `For those dates the minimum stay is ${n} nights.`, ka: `ამ თარიღებზე დაჯავშნა მინიმუმ ${n} ღამითაა შესაძლებელი.` });
const tooManyReply = (guests, max) => ({ en: `Unfortunately none of our units fits ${guests} guests, the largest takes up to ${max}.`, ka: `სამწუხაროდ, არცერთი ჩვენი ნომერი ${guests} სტუმარს ვერ იტევს, ყველაზე დიდი ${max} სტუმრამდეა.` });
const ASK = {
  both: { en: 'How many guests will you be, and would you like an apartment with a kitchen or without?', ka: 'რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' },
  guests: { en: 'How many guests will you be?', ka: 'რამდენი სტუმარი იქნებით?' },
  kitchen: { en: 'Would you like an apartment with a kitchen or without?', ka: 'სამზარეულოთი გსურთ ბინა თუ მის გარეშე?' },
};
/** Before there are dates: the dates, and nothing else (owner, 29 Dec). */
const ASK_DATES = { en: 'Which exact dates would you like, check-in and checkout?', ka: 'გთხოვთ, მოგვწეროთ ზუსტი თარიღები: შესვლისა და გასვლის დღე.' };

const ASK_CHECKOUT = { en: 'Until which date would you like to stay?', ka: 'რომელ რიცხვამდე გსურთ დარჩენა?' };
const ASK_CHECKIN = { en: 'Which day would you like to check in?', ka: 'რომელ დღეს გსურთ შესვლა?' };

const SEND_EXACT = 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it and no question of your own. Answer any other question the guest asked after a blank line.';
/** A result whose exact reply always goes out: a question, or why nothing can be offered. */
const fixed = (kind, { en, ka }, extra = {}) => ({ ok: true, kind, always: true, replyEnglish: en, replyGeorgian: ka, ...extra, note: `${SEND_EXACT} Name no unit and give no price.` });
const BOOKING_LINE = {
  en: (t) => `On Booking.com: about ${t.bookingLowGel}–${t.bookingHighGel} GEL for ${t.nights} nights (the lower price is for Booking members, in the app)`,
  ka: (t) => `Booking.com-ზე: დაახლოებით ${t.bookingLowGel}–${t.bookingHighGel} ლარი, ${t.nights} ღამე (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში)`,
};
const onlyOne = (t) => ({
  en: `For those dates only the ${t.label} is available: ${factsWithKitchen(t.code, 'en')}.`,
  ka: `ამ თარიღებზე თავისუფალია მხოლოდ ${t.label}: ${factsWithKitchen(t.code, 'ka')}.`,
});

/** No price and no word on whether it is free: the Booking.com page with the dates. `linked` = units with their bookingLink. */
const linkAnswer = (linked) => ({
  ok: true, kind: 'no_data_link', stale: false, always: true, options: linked.map((t) => ({ label: t.label, fits: true, bookingLink: t.bookingLink })),
  replyEnglish: `You can see which of our apartments are free for those dates, with the current prices, on Booking.com here: ${linked[0].bookingLink}`,
  replyGeorgian: `ამ თარიღებზე თავისუფალი ბინები და მიმდინარე ფასები შეგიძლიათ ნახოთ Booking.com-ზე: ${linked[0].bookingLink}`,
  note: `Live prices cannot be shown for those dates. ${SEND_EXACT} Give no price and do not say whether it is free.`,
});

/**
 * Stale data (older than 30 minutes, or a type's data missing): no price and
 * nothing about free units, and never a question (owner, 29 Dec). The kitchen
 * choice known: the units that fit; else the Booking.com page with the dates.
 */
function staleAnswer(fitting, { kitchen, guests, stay }) {
  const linked = fitting.map((t) => ({ ...t, bookingLink: bookingLink(t.code, stay) })).sort((a, b) => num(a.maxGuests, Infinity) - num(b.maxGuests, Infinity));
  const note = `Live prices cannot be shown right now. ${SEND_EXACT} Give no price and do not say whether it is free.`;
  let fits = kitchen ? chooseUnits(linked, kitchen, guests || 1).types : [];
  if (kitchen === 'with' && !guests) fits = linked.filter((t) => t.kitchen);
  if (!fits.length) return { ...linkAnswer(linked), kind: 'stale_link', stale: true };
  return { ok: true, kind: 'stale_fits', stale: true, kitchen, replyEnglish: linkOnlyReply(fits, 'en'), replyGeorgian: linkOnlyReply(fits, 'ka'), options: fits.map((t) => ({ label: t.label, fits: true, bookingLink: t.bookingLink })), note };
}

/**
 * The whole answer to a stay with dates (owner, 29 Dec): what the data allows,
 * and at most one question message in a conversation.
 *   1. something free but the stay too short: the minimum stay, nothing offered;
 *   2. nothing free: fully booked until the first free day (owner, 30 Dec); when
 *      that day is not known, fully booked for those dates, and other dates are
 *      offered, once in a conversation. No word on the minimum stay;
 *   3. one category free: only that one, described, with its price;
 *   4. several, with and without a kitchen, and the guest did not choose: one
 *      question (with the number of guests when that is missing too);
 *   5. else the prices. The number of guests is asked only with the kitchen
 *      question, or when it really changes the price.
 * `raw` = quoteStay's answer; known = { kitchen: 'with' | 'without' | 'any' |
 * null, guests: number | null }; asked = { questions, otherDates }: already
 * asked or offered in this conversation. until = the first free day after every
 * check-in day the guest gave (untilDay), or null.
 */
function stayAnswer(raw, nowMs, { kitchen = null, guests = null, stay, asked = {}, until = null }) {
  if (!raw.ok) return { ok: false, error: raw.error };
  if (!raw.types.length) return { ok: false, error: 'no units to check (settings/booking_deals missing)' };
  const offer = asked.otherDates ? { en: '', ka: '' } : OTHER_DATES;
  const withOffer = (t) => ({ en: t.en + offer.en, ka: t.ka + offer.ka });
  const options = raw.types.map(optionOf);
  const fitting = raw.types.filter((t) => t.reason !== 'too_many_guests');
  if (!fitting.length) return fixed('too_many_guests', tooManyReply(guests, Math.max(...raw.types.map((t) => num(t.maxGuests)))), { available: false, options });

  // Something free but the stay too short: the minimum stay. Nothing free: fully booked, whatever the
  // minimum (owner, 29 Dec). A stay that is too short for every unit is impossible either way, so for it
  // the last known data also counts when it is some hours old.
  const age = dataAgeMinutes(raw.types, nowMs);
  const stale = age > STALE_AFTER_MINUTES;
  const booked = () => (until && !stale ? fixed('fully_booked', bookedUntil(until), { available: false, until, options: [] })
    : fixed('fully_booked', withOffer(FULLY_BOOKED), { available: false, options: [] }));
  const minStay = (n) => fixed('min_stay', minStayReply(n), { available: false, minNights: n, options: [] });
  const tooShort = fitting.filter((t) => t.reason === 'min_stay');
  // Free, but a day closed to arrival or departure: not possible (no reason given).
  const closedDay = fitting.some((t) => CLOSED_DAY.includes(t.reason));
  const notPossible = () => fixed('dates_not_possible', withOffer(DATES_NOT_POSSIBLE), { available: false, options: [] });
  if (stale) {
    if (fitting[0].nights < MIN_STAY_NIGHTS && age > MIN_STAY_VALID_MINUTES) return minStay(MIN_STAY_NIGHTS);
    if (age <= MIN_STAY_VALID_MINUTES && fitting.every((t) => t.nights < t.minNights)) return tooShort.length ? minStay(Math.min(...tooShort.map((t) => t.minNights))) : closedDay ? notPossible() : booked();
    return staleAnswer(fitting, { kitchen, guests, stay });
  }
  if (tooShort.length && !fitting.some((t) => t.available)) return minStay(Math.min(...tooShort.map((t) => t.minNights)));

  const free = fitting.filter((t) => t.available);
  if (!free.length) {
    if (closedDay) return notPossible();
    // Nights we have no rates for (far ahead), or a free night without a price: not "fully booked".
    if (fitting.some((t) => ['missing_night', 'no_price'].includes(t.reason))) return linkAnswer(fitting.map((t) => ({ ...t, bookingLink: bookingLink(t.code, stay) })));
    return booked();
  }

  const askGuests = (types) => !guests && !asked.questions && types.some((t) => t.guestsMatter);
  const answer = (kind, { en, ka }) => ({ ok: true, kind, stale: false, answered: true, available: true, replyEnglish: en, replyGeorgian: ka, options, note: `${SEND_EXACT} When the guest already chose and wants to book, use the bookingLink instead.` });

  if (free.length === 1 && fitting.length === raw.types.length) {
    const [t] = free;
    const text = onlyOne(t);
    if (askGuests(free)) return { ...fixed('only_one_ask', { en: `${text.en} ${ASK.guests.en}`, ka: `${text.ka} ${ASK.guests.ka}` }, { options }), note: SEND_EXACT };
    return answer('only_one', { en: `${text.en}\n\n${BOOKING_LINE.en(t)}`, ka: `${text.ka}\n\n${BOOKING_LINE.ka(t)}` });
  }

  const kinds = new Set(free.map((t) => t.kitchen));
  if (kinds.size > 1 && !kitchen && !asked.questions) return fixed('ask', ASK[guests ? 'kitchen' : 'both'], { needGuests: !guests, needKitchen: true });

  let types = free;
  let lead = null;
  if (kitchen === 'with' || kitchen === 'without') {
    const wanted = free.filter((t) => t.kitchen === (kitchen === 'with'));
    if (wanted.length) {
      types = wanted;
      // The Superior Apartment is enough up to its maximum; the big one only when it is not free or too small.
      if (kitchen === 'with' && guests) types = wanted.filter((t) => t.code === 'MAXELA').concat(wanted).slice(0, 1);
    } else if (kitchen === 'without') {
      const tooSmall = raw.types.some((t) => !t.kitchen && t.reason === 'too_many_guests');
      lead = tooSmall
        ? { en: `For ${guests} guests we only have apartments with a kitchen:`, ka: `${guests} სტუმრისთვის მხოლოდ სამზარეულოიანი ბინები გვაქვს:` }
        : { en: 'Nothing without a kitchen is free for those dates, but we have:', ka: 'სამზარეულოს გარეშე ნომერი ამ თარიღებზე თავისუფალი აღარ არის. თავისუფალია:' };
    }
  }
  if (askGuests(types)) return fixed('ask', ASK.guests, { needGuests: true, needKitchen: false });
  const withKitchen = !!lead || !kitchen || kitchen === 'any';
  const text = (lang) => `${lead ? `${lead[lang]}\n\n` : ''}${quoteReply(types, lang, { withKitchen })}`;
  return { ...answer('prices', { en: text('en'), ka: text('ka') }), options: types.map(optionOf) };
}

const fits = (raw) => (raw.ok ? raw.types.filter((t) => t.reason !== 'too_many_guests') : []);
const isFresh = (types, nowMs) => dataAgeMinutes(types, nowMs) <= STALE_AFTER_MINUTES;

/** The first free day after all of the guest's check-in days, or null: old data, data that ends first, or a free day among theirs. */
function untilDay(raw, { rates = {} }, checkIns, nowMs) {
  const types = fits(raw);
  if (!isFresh(types, nowMs)) return null;
  const days = [...checkIns].sort();
  const free = firstFreeDay(days[0], types.map((t) => rates[t.code]?.nights));
  return free && free > days[days.length - 1] ? free : null;
}

/**
 * The answer to every stay the guest named ("31 or 1 January"), checked at once:
 * the first one with something free, else the first that is not simply booked
 * (a minimum stay, for example), else fully booked. A stay without a checkout:
 * fully booked when no day can work, else only the checkout is asked.
 * Returns { raw, result, stay }.
 */
function staysAnswer(stays, data, nowMs, { today, kitchen, guests, asked }) {
  const checkIns = stays.map((x) => x.checkIn);
  const open = stays.find((x) => !x.checkOut);
  if (open) {
    const raw = quoteStay({ ...stays[0], checkOut: addDays(stays[0].checkIn, MIN_STAY_NIGHTS), today }, data);
    const answer = (result) => ({ raw, result, stay: stays[0] });
    if (!raw.ok) return answer({ ok: false, error: raw.error });
    const types = fits(raw);
    const taken = types.length > 0 && isFresh(types, nowMs)
      && checkIns.every((d) => types.every((t) => canStart(data.rates?.[t.code]?.nights, d, { arrivalClosed: false }) === false));
    if (raw.types.length && (taken || !types.length)) {
      // Too many guests, or nothing on any of the days: the same answers as with a checkout.
      const none = { ...raw, types: raw.types.map((t) => (t.reason === 'too_many_guests' ? t : { ...t, available: false, reason: 'not_free' })) };
      return answer(stayAnswer(none, nowMs, { kitchen, guests, stay: stays[0], asked, until: untilDay(raw, data, checkIns, nowMs) }));
    }
    return answer(fixed('ask_checkout', ASK_CHECKOUT));
  }
  const all = stays.map((stay) => ({ stay, raw: quoteStay({ ...stay, today }, data) }));
  const until = untilDay(all[0].raw, data, checkIns, nowMs);
  for (const x of all) x.result = stayAnswer(x.raw, nowMs, { kitchen, guests, stay: x.stay, asked, until });
  if (!all[0].raw.ok) return all[0];
  const free = all.find((x) => x.raw.ok && x.raw.types.some((t) => t.available));
  const best = free || all.find((x) => x.result.ok && x.result.kind !== 'fully_booked') || all[0];
  if (free && stays.length > 1 && best.result.answered) {
    const line = datesLine(best.stay);
    best.result = { ...best.result, replyEnglish: `${line.en}\n\n${best.result.replyEnglish}`, replyGeorgian: `${line.ka}\n\n${best.result.replyGeorgian}` };
  }
  return best;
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
  description: 'Free units, the Booking.com price for the whole stay and a Booking.com link, from live data. New stays only. Call it as soon as a check-in day is known, with every check-in day the guest gave and what they already said; leave out checkOut, adults, kitchen and kitchenWords when the guest did not say them. It gives the exact reply, with a question only when one is needed.',
  input_schema: {
    type: 'object',
    properties: {
      checkIn: { type: 'string', description: 'Check-in date, YYYY-MM-DD' },
      checkOut: { type: 'string', description: 'Checkout date, YYYY-MM-DD; leave out when the guest gave neither a checkout nor how long.' },
      otherStays: {
        type: 'array',
        description: 'The other days when the guest gave more than one possible check-in day ("31 or 1"), each with its own checkout.',
        items: { type: 'object', properties: { checkIn: { type: 'string', description: 'YYYY-MM-DD' }, checkOut: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['checkIn'] },
      },
      adults: { type: 'integer', description: 'Number of adults, 1 or more; leave out until the guest said it.' },
      children: { type: 'integer', description: 'Number of children, 0 if none (babies not counted).' },
      kitchen: { type: 'string', enum: KITCHEN_CHOICES, description: 'with, without, or any (the guest said it does not matter).' },
      kitchenWords: { type: 'string', description: 'The guest\'s own words for the kitchen choice, copied exactly; empty if not said.' },
    },
    required: ['checkIn'],
  },
};

const normText = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
// Words that only name a room or apartment do not answer the kitchen question.
const NOT_A_KITCHEN_ANSWER = /^(?:(?:a|an|the|do|you|have|for|free|room|rooms|apartment|apartments|flat|place|unit|ოთახი|ბინა|\d+|people|persons?|guests?)[\s,.?!]*)+$/i;
// Did the guest write any date? A day word, or a number that is not a count of people, nights, rooms or money.
const DAY_WORDS = /\b(?:today|tonight|tomorrow|now|weekend|week|month|new year|christmas|easter|mon|tue|wed|thu|fri|sat|sun)(?:day|nesday|rsday|urday|sday)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|დღეს|ამაღამ|ხვალ|ზეგ|კვირა|შაბათ|პარასკევ|ხუთშაბათ|ოთხშაბათ|სამშაბათ|ორშაბათ|ახალ წელ|იანვ|თებერვ|მარტ|აპრილ|მაის|ივნის|ივლის|აგვისტ|სექტემბ|ოქტომბ|ნოემბ|დეკემბ|сегодня|завтра|выходн|недел|понедельник|вторник|сред[ау]|четверг|пятниц|суббот|воскресень|новый год|январ|феврал|март|апрел|ма[йя]\b|июн|июл|август|сентябр|октябр|ноябр|декабр|\[(?:image|document|audio|video)/i;
const COUNTED = /\d+(?:\s*(?:-|–|or|to|ან)\s*\d+)?\s*(?:x\s*)?(?:people|persons?|pax|adults?|guests?|kids?|child(?:ren)?|babies|baby|friends?|of us|rooms?|beds?|bedrooms?|apartments?|units?|nights?|days?|gel|lari|usd|eur|dollars?|euros?|[₾$€]|ადამიან|კაც|სტუმ|ბავშვ|ოთახ|საწოლ|ღამ|დღე|დღით|ლარ|ნომ|человек|чел|взросл|гост|дет|ребен|ноч|дн|комнат|лари)/giu;
const NIGHTS_SAID = /\d+\s*(?:nights?|days?|ღამ|დღე|დღით|ноч|дн)|\b(?:one|two|three|four|five|six|seven|a) (?:nights?|days?|week)\b/i;
/** 'dates' (a date may be there: the model reads it), 'nights' (only how long) or null. */
function datesSaid(texts) {
  const t = texts.map((x) => String(x || '').replace(/\[(?:just now|\d+ (?:min|hours?|days?) ago)\]/gi, ' ').replace(/https?:\S+/g, ' ')).join('\n');
  if (DAY_WORDS.test(t)) return 'dates';
  const numbers = (t.replace(COUNTED, ' ').match(/\d+/g) || []).map(Number);
  if (numbers.some((n) => n >= 1 && n <= 31)) return 'dates';
  return NIGHTS_SAID.test(t) ? 'nights' : null;
}

/**
 * "The 9th and 10th", "today and tomorrow": days named one by one are nights, so
 * the checkout is the day after the last one. True when the model read such words
 * as a single night.
 */
function namedDaysAsOneNight({ checkIn, checkOut, today }, texts) {
  if (!isYmd(checkIn) || !isYmd(checkOut) || daysBetween(checkIn, checkOut) !== 1) return false;
  const t = texts.map((x) => String(x || '')).join('\n');
  if (checkIn === today && /\b(?:today|tonight) (?:and|&) tomorrow\b|დღეს და ხვალ|сегодня и завтра/i.test(t)) return true;
  const [first, second] = [checkIn, checkOut].map((d) => Number(d.slice(8, 10)));
  return [...t.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\s*(?:and|&|და|и)\s*(?:the )?(\d{1,2})(?!\d)/gi)].some((m) => Number(m[1]) === first && Number(m[2]) === second);
}

/** A unit named by the guest is a kitchen choice: 'with', 'without', or null (none, or both kinds named). */
function unitNamed(texts) {
  const t = texts.join('\n');
  const withKitchen = /\bsuperior\b|\b(?:three|3)[- ]?bed ?rooms?\b|სუპერიორ|სამსაძინებლ/i.test(t);
  const without = /\btriple\b|ტრიპლ/i.test(t);
  return withKitchen === without ? null : withKitchen ? 'with' : 'without';
}

const ASKED_RE = /how many guests|kitchen or without|რამდენი სტუმარი იქნებით|სამზარეულოთი გსურთ/i;
const OTHER_DATES_RE = /check other dates|სხვა თარიღები შევამოწმ/i;

/**
 * Runs one check_availability call for the bot: loads the data, checks, and
 * returns { query, result (what the model sees), summary (one line for the logs) }.
 * The kitchen choice must come from the guest: when kitchenWords is empty, or
 * not found in `guestTexts` (the guest's messages, when given), it counts as not
 * said. `assistantTexts` = the bot's messages in this conversation: a question or
 * the offer of other dates goes out once.
 * staleMinutes: the data's age when the result is stale, else null (the
 * caller alerts the owner, at most once an hour).
 * Never throws: an error gives the model { ok: false } and it escalates.
 */
async function runAvailabilityTool(input, { load, nowMs = Date.now(), guestTexts = null, assistantTexts = [] }) {
  const query = {
    checkIn: String(input?.checkIn || ''),
    checkOut: String(input?.checkOut || ''),
    adults: Number(input?.adults),
    children: input?.children === undefined ? 0 : Number(input?.children),
    kitchen: KITCHEN_CHOICES.includes(input?.kitchen) ? input.kitchen : 'any',
    today: tbilisiToday(nowMs),
  };
  const words = normText(input?.kitchenWords);
  const why = !words ? 'not said'
    : NOT_A_KITCHEN_ANSWER.test(words) ? `"${words}" is not a kitchen answer`
      : Array.isArray(guestTexts) && !guestTexts.some((t) => normText(t).includes(words)) ? `"${words}" not in their messages` : null;
  const guestsKnown = Number.isInteger(query.adults) && query.adults >= 1;
  const kitchen = why ? unitNamed(guestTexts || []) : query.kitchen;
  const guests = guestsKnown ? query.adults + (Number.isInteger(query.children) && query.children > 0 ? query.children : 0) : null;
  const said = `guests ${guests ?? 'not said'}, kitchen ${why && kitchen ? `${kitchen} (unit named)` : why || `${kitchen} ("${words}")`}`;
  if (Array.isArray(guestTexts) && namedDaysAsOneNight(query, guestTexts)) query.checkOut = addDays(query.checkOut, 1);
  // The other days the guest gave ("31 or 1"): the ones that can be read and are not past.
  query.otherStays = (Array.isArray(input?.otherStays) ? input.otherStays : []).slice(0, MAX_OTHER_STAYS)
    .map((x) => ({ checkIn: String(x?.checkIn || ''), checkOut: query.checkOut ? String(x?.checkOut || '') : '' }))
    .filter((x) => isYmd(x.checkIn) && x.checkIn >= query.today && (!query.checkOut || (isYmd(x.checkOut) && daysBetween(x.checkIn, x.checkOut) >= 1)));
  // The guest wrote no date: the model made these up. Never checked; the dates are asked.
  const dated = Array.isArray(guestTexts) ? datesSaid(guestTexts) : 'dates';
  if (dated !== 'dates') return { query, result: fixed('ask_dates', dated === 'nights' ? ASK_CHECKIN : ASK_DATES), summary: 'ask dates: the guest wrote no date', staleMinutes: null };
  try {
    const stay = { checkIn: query.checkIn, checkOut: query.checkOut, adults: guestsKnown ? query.adults : ASSUMED_GUESTS, children: guestsKnown ? query.children : 0 };
    const data = await load();
    const asked = { questions: assistantTexts.some((t) => ASKED_RE.test(String(t))), otherDates: assistantTexts.some((t) => OTHER_DATES_RE.test(String(t))) };
    const { raw, result } = staysAnswer([stay, ...query.otherStays.map((x) => ({ ...stay, ...x }))], data, nowMs, { today: query.today, kitchen, guests, asked });
    const age = raw.ok ? dataAgeMinutes(raw.types, nowMs) : null;
    const staleMinutes = result.stale ? (Number.isFinite(age) ? Math.round(age) : -1) : null;
    const optionText = (o) => `${o.label}: ${o.available ? `${o.bookingLowGel}-${o.bookingHighGel}` : o.fits ? 'link only' : o.reason}`;
    const summary = !result.ok ? `error: ${result.error}`
      : `${result.kind.replace(/_/g, ' ')}${result.minNights ? ` (${result.minNights} nights)` : ''}${result.until ? ` until ${result.until}` : ''}${query.otherStays.length ? ` (${query.otherStays.length + 1} check-in days)` : ''}${result.stale ? `, data ${staleMinutes < 0 ? 'missing' : `${staleMinutes} min old`}` : ''}; ${said}${(result.options || []).length ? `; ${result.options.map(optionText).join('; ')}` : ''}`;
    return { query, result, summary, staleMinutes };
  } catch (err) {
    return { query, result: { ok: false, error: 'availability data could not be read' }, summary: `load failed: ${err?.message || err}`, staleMinutes: null };
  }
}

/**
 * No dates yet: the reply asks for the dates and nothing else (owner, 29 Dec).
 * A reply that asks for the dates and also about guests or the kitchen loses the
 * second part: in one sentence, the sentence becomes ASK_DATES; a sentence of its
 * own is dropped, and so is a paragraph asking for the name on a booking (a new
 * guest has none). Any other reply is returned unchanged.
 */
const EXACT_DATES_KA = /ზუსტი თარიღ/; // the model's own spelling of ASK_DATES.ka
function onlyDatesQuestion(text, guestTexts = []) {
  const own = datesOnly(text);
  // "For 5 days" is said already: only the check-in day is missing.
  if (datesSaid(guestTexts) !== 'nights') return own;
  return own.replace(ASK_DATES.en, ASK_CHECKIN.en).replace(ASK_DATES.ka, ASK_CHECKIN.ka);
}
function datesOnly(text) {
  const t = String(text || '');
  if (!DATES_Q.test(t) || !(ASK_PARA.test(t) || NAME_PARA.test(t) || EXACT_DATES_KA.test(t))) return t;
  return t.split(/\n\s*\n/).filter((para) => DATES_Q.test(para) || !NAME_PARA.test(para)).map((para) => para.split(/(?<=[.?!])\s+/).map((x) => {
    if (EXACT_DATES_KA.test(x)) return ASK_DATES.ka;
    if (!ASK_PARA.test(x)) return /for how many/i.test(x) && DATES_Q.test(x) ? ASK_DATES.en : x;
    return DATES_Q.test(x) ? ASK_DATES[KA_LETTERS.test(x) ? 'ka' : 'en'] : '';
  }).filter(Boolean).join(' ')).filter(Boolean).join('\n\n');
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
      body: { query, dataAgeMinutes: Math.round(dataAgeMinutes(result.types, nowMs)), types: result.types, botSees: stayAnswer(result, nowMs, { kitchen: params.kitchen ? query.kitchen : null, guests: query.adults + query.children, stay: query }) },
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
  firstFreeDay,
  MONTHS_EN,
  MONTHS_KA_UNTIL,
  quoteReply,
  linkOnlyReply,
  enforceQuoteReply,
  roundGel,
  dataAgeMinutes,
  stayAnswer,
  onlyDatesQuestion,
  ASK_DATES,
  loadAvailabilityData,
  runAvailabilityTool,
  availabilityEndpoint,
  tbilisiToday,
};
