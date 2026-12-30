'use strict';

// Extra nights for a guest who is staying now or arriving soon (owner, 9 Dec):
// the bot's check_extension tool. The nights from the guest's current checkout
// up to the night before the new checkout are checked for THEIR unit type only,
// with the same price check as a new stay (availability.js quoteStay: free >= 1
// every night, not closed, not closed to arrival on the first extra night, not
// closed to departure on the new checkout, the minimum stay, guests fit).
//   all free: the Booking.com price and a link with the extra dates filled in,
//     and the owner is told the guest was sent the link;
//   anything else (a night not free or closed, the minimum stay, price data
//     older than 30 minutes, the booking not matched): "Let me check with the
//     host", and the owner gets the extra nights with each night's state.
// The replies are built here so they are exact; the worker sends the owner
// alert (WhatsApp + push) after the reply reached the guest. Late checkout
// (a few hours later on the checkout day) is not this: it keeps its scenario.
//
// One extra night (owner, 13 Dec: "next night", "one more night", "tomorrow
// too"): the same check without the 2-night minimum. Free: the price for that
// night in cash, left in the apartment on the checkout day (the Booking.com
// regular price minus 15%); the owner is told. Taken or closed: "already taken" and
// a normal alert (the owner may have blocked it for this guest). The bot never
// creates a reservation.
//
// Special periods (owner, 15 Dec): when that night's minimum stay is above 2
// (New Year), no cash price: taken or closed is "already taken" with no alert;
// free is "I'll check and get back to you." and the owner decides (alert).
//
// The guest's own room (owner, 21 Dec): the unit type (category) alone decides
// what the guest is told. When their own room has another booking on those
// nights, the owner's alert says which booking to move and where to; the guest
// is told nothing about it. A "fake fake" reservation is the owner's own block:
// the room is not free, but there is no booking to move.

const { quoteStay, stayNightDates, dataAgeMinutes, tbilisiToday, STALE_AFTER_MINUTES } = require('./availability');
const { placeLabel, cleanParam } = require('./ownerAlert');
const { isHolding, HOLDING_LINE } = require('./replyGuards');
const { isRoomBlock } = require('./guestLookup');

// Knowledge base unit type (kb.units[room].type) -> live_rates / booking_deals type.
const TYPE_CODES = { triple: 'ROOMS', superior: 'MAXELA', threeBedroom: 'BIG_APT' };
// The category in the owner's alert: "a free Superior apartment".
const CATEGORY_NAMES = { triple: 'Triple', superior: 'Superior', threeBedroom: 'Three-Bedroom' };
const MAX_LISTED_NIGHTS = 10;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// One extra night: the Booking.com regular price (bookingHigh) minus 15%, in cash.
const ONE_NIGHT_DISCOUNT = 0.15;
// A night whose minimum stay is above this is a special period (New Year): no cash price.
const SPECIAL_MIN_NIGHTS = 2;
const ONE_NIGHT_OFFER_MAX_AGE_MINUTES = 24 * 60;
const ONE_NIGHT_TAKEN = { en: 'Sorry, that night is already taken.', ka: 'სამწუხაროდ, ეს ღამე უკვე დაკავებულია.' };
/** The reply when the one extra night is free in our data (owner's wording, 29 Dec): the data can be old, so it is never promised. */
function oneNightReply(price, lang) {
  if (lang === 'ka') return `სავარაუდოდ, თავისუფალია, უნდა გადავამოწმოთ. თუ დადასტურდა, ღირებულება იქნება ${price} ლარი, მხოლოდ ნაღდი ანგარიშსწორებით, თანხა შეგიძლიათ ბინაში დატოვოთ გასვლის დღეს.`;
  return `It should be free, but we need to check. If it is, it will cost ${price} GEL, cash only, you can leave the amount in the apartment on checkout day.`;
}
/** The fixed part of that reply, in both languages: this message was a one-night cash offer. */
const ONE_NIGHT_OFFER_RE = /it will cost \d+ GEL, cash only|ღირებულება იქნება \d+ ლარი, მხოლოდ ნაღდი/;
/** The cash price of one extra night from its Booking.com regular price. */
const oneNightPrice = (bookingHighGel) => Math.round(Number(bookingHighGel) * (1 - ONE_NIGHT_DISCOUNT));
// The guest asks for exactly one more night ("next night", "one more night", "tomorrow too", "pay for the next night").
const ONE_NIGHT_RE = /\b(?:(?:the |for )?next night|one more night|1 more night|another night|one extra night|an extra night|one night more|tomorrow (?:too|also|as well)|stay (?:until|till) tomorrow)\b|კიდევ ერთი ღამ|ერთი ღამით კიდევ|ხვალაც დავრჩ|еще (?:одну|на одну) ноч|ещё (?:одну|на одну) ноч/i;
const wantsOneNight = (text) => ONE_NIGHT_RE.test(String(text || '').replace(/\[[^\]]*\]/g, ' '));
// The model asked "until which date" (or only said it will check) instead of checking the one night.
const ASKS_DATE_RE = /until which date|which date would you like|რომელ რიცხვამდე/i;

const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** "2026-12-15" -> "15 Dec". */
const dayLabel = (ymd) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;

// "We", never "the host" before the handover (owner, 16 Dec): the holding sentence.
const CHECK_WITH_HOST = { en: HOLDING_LINE.en, ka: HOLDING_LINE.ka };
// Booking not matched: the full name on the booking (and the date when missing), in one message.
const NAME_ASK = {
  withDate: { en: 'Could you send me the full name on your booking and until which date you would like to stay?', ka: 'გთხოვთ, მოგვწეროთ ჯავშანზე მითითებული სრული სახელი და რომელ რიცხვამდე გსურთ დარჩენა.' },
  only: { en: 'Could you send me the full name on your booking?', ka: 'გთხოვთ, მოგვწეროთ ჯავშანზე მითითებული სრული სახელი.' },
};
/** True when one of the bot's earlier messages (this stay) asked for the full name on the booking. */
const nameAskedIn = (assistantTexts) => (assistantTexts || []).some((t) => /full name on your booking|full name exactly as on the booking|ჯავშანზე მითითებული სრული სახელი/i.test(String(t || '')));

/** The reply when every extra night is free. */
function extensionReply({ label, low, high, nights, link }, lang) {
  if (lang === 'ka') {
    return `კარგი ამბავია, ეს ღამეები თავისუფალია. Booking.com-ზე ${nights} ღამე დაახლოებით ${low}–${high} ლარი ღირს (დაბალი ფასი Booking-ის წევრებისთვისაა, აპლიკაციაში). დამატებითი ღამეების დაჯავშნა შეგიძლიათ აქ: ${link} გთხოვთ, იქ აირჩიოთ „${label}“ და დაჯავშნის შემდეგ მოგვწეროთ, რათა იმავე ბინაში დაგტოვოთ.`;
  }
  return `Good news, those nights are available. On Booking.com it's about ${low}–${high} GEL for ${nights} ${nights === 1 ? 'night' : 'nights'} (the lower price is for Booking members, in the app). You can book the extra nights here: ${link}. Please choose "${label}" there, and send us a message once it's booked so we can keep you in the same apartment.`;
}

/** Each extra night's state for the owner: free, closed, taken or no data. */
function nightStates(nights, byDate = {}) {
  return nights.map((d) => {
    const n = byDate[d];
    const state = !n ? 'no data' : n.closed === true ? 'closed' : !(Number(n.free) >= 1) ? 'taken' : 'free';
    return { date: d, state };
  });
}

/** "15 Dec free, 16 Dec closed, 17 Dec taken" (long extensions: only the nights that are not free). */
function nightsText(states) {
  if (states.length <= MAX_LISTED_NIGHTS) return states.map((s) => `${dayLabel(s.date)} ${s.state}`).join(', ');
  const notFree = states.filter((s) => s.state !== 'free');
  return `${states.length} nights, ${notFree.length ? `not free: ${notFree.map((s) => `${dayLabel(s.date)} ${s.state}`).join(', ')}` : 'all free'}`;
}

const nightsRange = (nights) => (nights.length === 1 ? dayLabel(nights[0]) : `${dayLabel(nights[0])} to ${dayLabel(nights[nights.length - 1])}`);

const isCancelled = (status) => ['CL', 'CANCELLED'].includes(String(status || '').toUpperCase());

/**
 * For the owner, when the category is free: what to do about the guest's own
 * room ('' when it is free too). `bookings` = every booking with a checkout on
 * or after the guest's checkout; `stay.categoryRooms` = the category's rooms.
 * The rooms offered are free for the whole of the booking to move.
 */
function ownRoomNote(bookings, stay, { checkout, newCheckOut }) {
  const day = (v) => String(v || '').slice(0, 10);
  const room = String(stay.roomCode);
  const live = (Array.isArray(bookings) ? bookings : []).filter((b) => b && !isCancelled(b.status));
  const inRoom = (code, from, to) => live.filter((b) => b.roomCode === code && day(b.checkin) < to && from < day(b.checkout));
  // The guest's own booking is not in the list: the read failed or the room differs, so the list can't be trusted.
  if (!live.some((b) => b.roomCode === room && !isRoomBlock(b) && day(b.checkout) === checkout)) {
    return `Own room ${room} could not be checked: look for another booking there before you confirm.`;
  }
  const category = `${CATEGORY_NAMES[stay.unitType]} apartment`;
  const freeRooms = (from, to) => (stay.categoryRooms || []).filter((code) => code !== room && !inRoom(code, from, to).length);
  return inRoom(room, checkout, newCheckOut)
    .sort((x, y) => day(x.checkin).localeCompare(day(y.checkin)))
    .map((b) => {
      const [from, to] = [day(b.checkin), day(b.checkout)];
      if (isRoomBlock(b)) {
        const forGuest = freeRooms(checkout, newCheckOut);
        return `Own room ${room} is blocked by you ("fake fake") from ${dayLabel(from)} to ${dayLabel(to)}: remove the block${forGuest.length
          ? ` or move this guest to a free ${category} (free: ${forGuest.join(', ')}).`
          : `, no other ${category} is free.`}`;
      }
      const free = freeRooms(from, to);
      const head = `Own room ${room} has another booking from ${dayLabel(from)}`;
      return free.length
        ? `${head}: move that booking to a free ${category} (free: ${free.join(', ')}).`
        : `${head}, and no other ${category} is free for all of it (${dayLabel(from)} to ${dayLabel(to)}): decide yourself.`;
    }).join(' ');
}

/** The owner alert with the own-room note: last in the message, first in the push (a push is cut at 180 characters). */
function withRoomNote(out, note) {
  if (!note) return out;
  const { alert } = out;
  return { ...out, alert: { ...alert, issue: `${alert.issue} ${note}`, pushBody: `${note} ${alert.pushBody}` }, summary: `${out.summary}; own room taken or not checked, the owner is told` };
}

/** Why the extension can't be offered, for the owner, from quoteStay's reason. */
function reasonText(t, { guests, firstNight, newCheckOut }) {
  switch (t.reason) {
    case 'too_many_guests': return `${guests} guests is more than the ${t.label} fits (${t.maxGuests})`;
    case 'min_stay': return `the extension is shorter than the minimum stay (${t.minNights} nights)`;
    case 'closed_arrival': return `${dayLabel(firstNight)} is closed to arrival`;
    case 'closed_departure': return `${dayLabel(newCheckOut)} is closed to departure`;
    case 'no_price': return 'a night has no price';
    case 'missing_night': return 'a night has no data';
    case 'closed': return 'a night is closed';
    default: return 'a night is not free';
  }
}

/**
 * The tool's answer and the owner alert, pure. `stay` = { roomCode, checkout,
 * guests, unitType, categoryRooms } from the guest's booking (checkout = the
 * whole stay's last checkout); `input` = the tool input; `data` = { rates, deals, bookings }.
 * Returns { result (what the model sees), alert ({ ok, issue, pushBody }) or null, summary, staleMinutes }.
 */
function extensionResult(input, stay = {}, data = {}, nowMs = Date.now()) {
  const checkout = isYmd(stay.checkout) ? stay.checkout : null;
  const code = TYPE_CODES[stay.unitType] || null;
  // The host already agreed a price, extension or deal with this guest in this chat (owner, 16 Dec): no price or offer of our own.
  if (stay.ownerDeal) {
    const asked = isYmd(input?.newCheckOut) ? `new checkout ${dayLabel(input.newCheckOut)}` : Number(input?.extraNights) > 0 ? `${Number(input.extraNights)} extra night(s)` : 'extra nights';
    const line = `Stay extension (${asked}): you already agreed a price or deal with this guest in this chat, so the bot gave no price or offer and said it will check.`;
    return {
      result: { ok: true, available: false, replyEnglish: CHECK_WITH_HOST.en, replyGeorgian: CHECK_WITH_HOST.ka, note: 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, with nothing before it and no [ESCALATE] tag: the host is told in code. Give no price and do not say whether the nights are free.' },
      alert: { ok: false, issue: line, pushBody: `${asked[0].toUpperCase()}${asked.slice(1)}: you agreed a deal with this guest, bot gave no price.` },
      summary: 'the host already made a deal in this chat: no price, check with the host',
      staleMinutes: null,
    };
  }
  const extraNights = Number.isInteger(Number(input?.extraNights)) ? Number(input.extraNights) : 0;
  const newCheckOut = isYmd(input?.newCheckOut) ? input.newCheckOut
    : checkout && extraNights > 0 ? addDays(checkout, extraNights) : null;
  // details: for the WhatsApp alert; short: the push's shorter version (a push body is cut at 180 characters).
  const checkWithHost = (why, details = '', short = details) => ({
    result: {
      ok: true,
      available: false,
      replyEnglish: CHECK_WITH_HOST.en,
      replyGeorgian: CHECK_WITH_HOST.ka,
      note: 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, with nothing before it and no [ESCALATE] tag: the host is told in code. Give no price and do not say whether the nights are free.',
    },
    alert: {
      ok: false,
      issue: `Stay extension, the bot said it will check with you: ${details}${details ? '. ' : ''}Reason: ${why}.`,
      pushBody: `${short}${short ? '. ' : ''}Bot said it will check with you.`,
    },
    summary: `check with the host: ${why}${details ? ` (${details})` : ''}`,
  });

  // Booking not matched (no form, not found by the lookup): ask for the full
  // name on the booking first (the worker's booking lookup then searches it);
  // only when the guest was already asked and it is still not found, the host.
  if (!checkout || !stay.roomCode || !code) {
    if (!stay.nameAsked) {
      const ask = newCheckOut ? NAME_ASK.only : NAME_ASK.withDate;
      return { result: { ok: true, needName: true, ask, note: `The guest's booking is not matched yet. Ask only, in one short message: ${ask.en} (Georgian: ${ask.ka})` }, alert: null, summary: 'booking not matched: ask for the full name', staleMinutes: null };
    }
    const when = newCheckOut ? `new checkout ${dayLabel(newCheckOut)}` : 'new checkout not given';
    return { ...checkWithHost('the guest\'s booking is not matched, also not by the name they were asked for, so the nights were not checked', when, `${when[0].toUpperCase()}${when.slice(1)}, booking not found`), staleMinutes: null };
  }
  if (!newCheckOut) {
    return { result: { ok: true, needDate: true, note: 'Ask only: Until which date would you like to stay? (Georgian: რომელ რიცხვამდე გსურთ დარჩენა?)' }, alert: null, summary: 'no new checkout date: ask', staleMinutes: null };
  }
  if (newCheckOut <= checkout) {
    return {
      result: { ok: true, notLater: true, currentCheckout: checkout, note: `The date is not after the guest's checkout (${checkout}), so this is not an extension. Leaving a few hours later on the checkout day is the late checkout scenario; an earlier date is the date change scenario.` },
      alert: null,
      summary: `${newCheckOut} is not after the checkout ${checkout}`,
      staleMinutes: null,
    };
  }
  const guests = Number(stay.guests) > 0 ? Number(stay.guests) : Number(input?.guests) > 0 ? Number(input.guests) : 0;
  if (!guests) {
    return { result: { ok: true, needGuests: true, ask: { en: 'How many guests will you be?', ka: 'რამდენი სტუმარი იქნებით?' }, note: 'The booking has no guest count: ask only: How many guests will you be? (Georgian: რამდენი სტუმარი იქნებით?)' }, alert: null, summary: 'guest count unknown: ask', staleMinutes: null };
  }

  const nights = stayNightDates(checkout, newCheckOut);
  const unitLabel = data.deals?.types?.[code]?.label || code;
  if (nights.length === 1) return oneNightResult({ stay, checkout, newCheckOut, night: nights[0], code, unitLabel, guests, data, nowMs, checkWithHost });
  const head = (states) => `current checkout ${dayLabel(checkout)}, extra nights ${states ? nightsText(states) : nightsRange(nights)} (new checkout ${dayLabel(newCheckOut)}), ${unitLabel}`;
  const pushHead = (states, why) => `Extra nights ${states ? nightsText(states) : nightsRange(nights)}, ${why}`;
  const raw = quoteStay({ checkIn: checkout, checkOut: newCheckOut, adults: guests, children: 0, today: tbilisiToday(nowMs) }, data);
  if (!raw.ok) {
    const why = /in the past/.test(raw.error) ? 'the current checkout is already past' : raw.error;
    return { ...checkWithHost(why, head(), pushHead(null, why)), staleMinutes: null };
  }
  const t = raw.types.find((x) => x.code === code);
  if (!t) return { ...checkWithHost(`no price data for the ${unitLabel}`, head(), pushHead(null, 'no price data')), staleMinutes: null };
  const states = nightStates(nights, data.rates?.[code]?.nights);
  const age = dataAgeMinutes([t], nowMs);
  if (age > STALE_AFTER_MINUTES) {
    const staleMinutes = Number.isFinite(age) ? Math.round(age) : -1;
    const why = `the price data is ${staleMinutes < 0 ? 'missing' : `${staleMinutes} minutes old`}`;
    return { ...checkWithHost(why, head(states), pushHead(states, why)), staleMinutes };
  }
  if (!t.available) {
    const why = reasonText(t, { guests, firstNight: nights[0], newCheckOut });
    return { ...checkWithHost(why, head(states), pushHead(states, why)), staleMinutes: null };
  }

  const quote = { label: t.label, low: t.bookingLowGel, high: t.bookingHighGel, nights: t.nights, link: t.bookingLink };
  const price = `about ${quote.low}–${quote.high} GEL`;
  return withRoomNote({
    result: {
      ok: true,
      available: true,
      replyEnglish: extensionReply(quote, 'en'),
      replyGeorgian: extensionReply(quote, 'ka'),
      bookingLink: quote.link,
      note: 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it and no [ESCALATE] tag: the host is told in code.',
    },
    alert: {
      ok: true,
      issue: `Stay extension: ${head()}, ${price}. Guest was sent the link to book the extension.`,
      pushBody: `Extra nights ${nightsRange(nights)} (new checkout ${dayLabel(newCheckOut)}), ${price}. Guest was sent the link to book the extension.`,
    },
    summary: `all ${t.nights} night(s) free: ${quote.low}-${quote.high} GEL, link sent`,
    staleMinutes: null,
  }, ownRoomNote(data.bookings, stay, { checkout, newCheckOut }));
}

/** One extra night (see the top of this file). */
function oneNightResult({ stay, checkout, newCheckOut, night, code, unitLabel, guests, data, nowMs, checkWithHost }) {
  const what = `One extra night ${dayLabel(night)} (new checkout ${dayLabel(newCheckOut)}), ${unitLabel}`;
  const raw = quoteStay({ checkIn: checkout, checkOut: newCheckOut, adults: guests, children: 0, today: tbilisiToday(nowMs), ignoreMinStay: true }, data);
  if (!raw.ok) {
    const why = /in the past/.test(raw.error) ? 'the current checkout is already past' : raw.error;
    return { ...checkWithHost(why, what, what), staleMinutes: null };
  }
  const t = raw.types.find((x) => x.code === code);
  if (!t) return { ...checkWithHost(`no price data for the ${unitLabel}`, what, what), staleMinutes: null };
  const age = dataAgeMinutes([t], nowMs);
  const nightMin = Number(data.rates?.[code]?.nights?.[night]?.minNights) || 0;
  // The cash offer may use data up to 24 hours old: "should be free", and the owner confirms every
  // extension (owner, 29 Dec). A refusal or a special period still needs data from the last 30 minutes.
  const offer = t.available && nightMin <= SPECIAL_MIN_NIGHTS;
  if (age > (offer ? ONE_NIGHT_OFFER_MAX_AGE_MINUTES : STALE_AFTER_MINUTES)) {
    const staleMinutes = Number.isFinite(age) ? Math.round(age) : -1;
    const why = `the price data is ${staleMinutes < 0 ? 'missing' : `${staleMinutes} minutes old`}`;
    return { ...checkWithHost(why, what, what), staleMinutes };
  }
  const note = 'Send replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it and no [ESCALATE] tag: the host is told in code.';
  const roomNote = t.available ? ownRoomNote(data.bookings, stay, { checkout, newCheckOut }) : '';
  if (nightMin > SPECIAL_MIN_NIGHTS) {
    if (!t.available && ['not_free', 'closed', 'closed_arrival', 'closed_departure'].includes(t.reason)) {
      return { result: { ok: true, available: false, replyEnglish: ONE_NIGHT_TAKEN.en, replyGeorgian: ONE_NIGHT_TAKEN.ka, note }, alert: null, summary: `one extra night ${night}: special period (minimum ${nightMin}), not free, guest told it is taken (no alert)`, staleMinutes: null };
    }
    if (t.available) {
      const line = `${what}: free, special period (minimum stay ${nightMin} nights), decide yourself. The guest was told "${HOLDING_LINE.en.replace(/\.$/, '')}", no price.`;
      return withRoomNote({
        result: { ok: true, available: false, replyEnglish: HOLDING_LINE.en, replyGeorgian: HOLDING_LINE.ka, note: `${note} Give no price.` },
        alert: { ok: false, issue: line, pushBody: `${dayLabel(night)} free, special period (min ${nightMin} nights): decide yourself. Guest told you will check.` },
        summary: `one extra night ${night} free in a special period (minimum ${nightMin}): the owner decides`,
        staleMinutes: null,
      }, roomNote);
    }
  }
  if (!t.available) {
    if (!['not_free', 'closed', 'closed_arrival', 'closed_departure'].includes(t.reason)) {
      return { ...checkWithHost(reasonText(t, { guests, firstNight: night, newCheckOut }), what, what), staleMinutes: null };
    }
    const state = t.reason === 'not_free' ? 'taken' : t.reason === 'closed' ? 'closed' : reasonText(t, { guests, firstNight: night, newCheckOut });
    const line = `${what}: ${state}. The guest was told it is taken; if you blocked it for them, confirm with the guest.`;
    return {
      result: { ok: true, available: false, replyEnglish: ONE_NIGHT_TAKEN.en, replyGeorgian: ONE_NIGHT_TAKEN.ka, note },
      alert: { ok: false, issue: line, pushBody: line },
      summary: `one extra night ${night}: ${state}, guest told it is taken`,
      staleMinutes: null,
    };
  }
  const price = oneNightPrice(t.bookingHighGel);
  const line = `${what}, ${price} GEL, cash left in the apartment, confirm with the guest.`;
  return withRoomNote({
    // For the automatic extension (stayExtension.js); the model never sees it.
    offer: { checkout, newCheckout: newCheckOut, price, roomNote },
    result: { ok: true, available: true, replyEnglish: oneNightReply(price, 'en'), replyGeorgian: oneNightReply(price, 'ka'), note },
    alert: { ok: true, issue: line, pushBody: line },
    summary: `one extra night ${night} free: ${price} GEL in cash (Booking.com ${t.bookingHighGel} GEL minus 15%)`,
    staleMinutes: null,
  }, roomNote);
}

/**
 * Runs one check_extension call: loads the data (only when it is needed) and
 * returns { query, result, alert, summary, staleMinutes }. `loadBookings(from)`
 * gives the bookings with a checkout on or after that day; when it fails the
 * answer stays and the owner is asked to look at the room. Never throws: a read error gives
 * "check with the host" and an alert.
 */
async function runExtensionTool(input, { stay, load, loadBookings, nowMs = Date.now() }) {
  const query = {
    newCheckOut: String(input?.newCheckOut || ''),
    extraNights: Number(input?.extraNights) || 0,
    guests: Number(input?.guests) || 0,
    room: stay?.roomCode || '',
    checkout: stay?.checkout || '',
  };
  try {
    const needsData = stay?.roomCode && TYPE_CODES[stay?.unitType] && isYmd(stay?.checkout);
    const [loaded, bookings] = needsData
      ? await Promise.all([load(), loadBookings ? loadBookings(stay.checkout).catch(() => null) : null])
      : [{}, null];
    const out = extensionResult(input, stay, { ...loaded, bookings }, nowMs);
    return { query, ...out };
  } catch (err) {
    const out = extensionResult({}, {}, {}, nowMs);
    return {
      query,
      result: { ok: true, available: false, replyEnglish: CHECK_WITH_HOST.en, replyGeorgian: CHECK_WITH_HOST.ka, note: out.result.note },
      alert: { ok: false, issue: 'Stay extension, the bot said it will check with you. Reason: the price data could not be read.', pushBody: 'Bot said it will check with you (the price data could not be read).' },
      summary: `load failed: ${err?.message || err}`,
      staleMinutes: null,
    };
  }
}

/**
 * One extra night the model did not check: the guest asked for it, and the
 * reply asks "until which date" or only says it will check. `check(input)` runs
 * check_extension for one night (-> its result). Returns the text to send in
 * `lang`, or null to keep the model's reply.
 */
async function oneNightFallbackText(plan, guestText, lang, check) {
  if (!wantsOneNight(guestText) || plan.urgent || plan.angry || plan.silent || plan.step) return null;
  const text = String(plan.text || '');
  const sentences = text.split(/(?<=[.?!])\s+/).filter(Boolean);
  if (!ASKS_DATE_RE.test(text) && !(sentences.length && sentences.every(isHolding))) return null;
  const result = await check({ newCheckOut: '', extraNights: 1, guests: 0 });
  if (result?.replyEnglish) return lang === 'ka' ? result.replyGeorgian : result.replyEnglish;
  return result?.ask?.[lang] || null;
}

/** Push for the owner: { title, body, url, tag }. */
function extensionPush(alert, { guestName, roomCode, phone }) {
  const name = cleanParam(guestName, 40, 'Guest');
  return {
    title: `Stay extension: ${placeLabel(roomCode)}`,
    body: cleanParam(`${name}: ${alert.pushBody}`, 180, alert.pushBody),
    url: '/checkin-admin',
    tag: `wa-extension-${String(phone || '').replace(/\D/g, '').slice(-6) || 'guest'}`,
  };
}

const KA_LETTERS = /[Ⴀ-ჿ]/;
// A paragraph of the model's own extension reply (or the late checkout wording, never right for extra nights).
const EXTENSION_PARA = /get back to you|(?:should be|it is|is) free\b.*(?:GEL|cash)|it will cost \d+|სავარაუდოდ, თავისუფალი|ღირებულება იქნება|შევამოწმებთ? და მოგწერთ|one night is \d|leave the amount in the apartment|ერთი ღამის ფასი|თანხა შეგიძლიათ ბინაში|that night is available|that night is already taken|ეს ღამე თავისუფალია|ეს ღამე უკვე დაკავებულია|those nights are available|book the extra nights|ეს ღამეები თავისუფალია|დამატებითი ღამეების|check with the host|მასპინძელთან შევამოწმებ|next guest arrival|booking\.com\/hotel\//i;

/**
 * Code guard: when check_extension gave a reply and the model's reply has its
 * wording, the link or the late checkout wording, the tool's reply in that
 * language goes first (exact), then the model's other paragraphs (its answer
 * to anything else the guest asked). Any other reply is returned unchanged.
 */
function enforceExtensionReply(text, ext) {
  if (!ext?.replyEnglish) return text;
  const paras = String(text).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  const own = paras.filter((p) => EXTENSION_PARA.test(p));
  if (!own.length) return text;
  const built = KA_LETTERS.test(own.join(' ')) ? ext.replyGeorgian : ext.replyEnglish;
  return [built, ...paras.filter((p) => !EXTENSION_PARA.test(p) && !/:\s*$/.test(p))].join('\n\n');
}

/** True when `text` (what reached the guest) has the tool's reply, so the owner alert goes out. */
const sentExtensionReply = (text, ext) => !!(text && ext?.replyEnglish && (text.includes(ext.replyEnglish) || text.includes(ext.replyGeorgian)));

// The bot's tool. Fixed text: changing it changes the cached prompt prefix.
const CHECK_EXTENSION_TOOL = {
  name: 'check_extension',
  description: 'Extra nights for a guest who is staying now or arriving soon, for their own unit type, from live data. Gives the exact reply to send.',
  input_schema: {
    type: 'object',
    properties: {
      newCheckOut: { type: 'string', description: 'New checkout date, YYYY-MM-DD; empty when a number of nights was given.' },
      extraNights: { type: 'integer', description: 'Number of extra nights; 0 when a date was given.' },
      guests: { type: 'integer', description: 'Only after the tool asked for it (needGuests); otherwise 0.' },
    },
    required: ['newCheckOut', 'extraNights', 'guests'],
  },
};

module.exports = {
  TYPE_CODES,
  CHECK_WITH_HOST,
  ONE_NIGHT_TAKEN,
  oneNightReply,
  ONE_NIGHT_OFFER_RE,
  oneNightPrice,
  wantsOneNight,
  oneNightFallbackText,
  ASKS_DATE_RE,
  NAME_ASK,
  nameAskedIn,
  CHECK_EXTENSION_TOOL,
  extensionReply,
  nightStates,
  extensionResult,
  runExtensionTool,
  extensionPush,
  enforceExtensionReply,
  sentExtensionReply,
};
