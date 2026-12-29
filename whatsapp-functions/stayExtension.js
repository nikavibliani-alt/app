'use strict';

// The automatic one-night extension (owner, 21 Dec 2026): the wording and the
// rules, pure. The bot offers one extra night (extension.js); the guest clearly
// agrees; 15 minutes later, unless the owner wrote in the chat, the runner
// (stayExtensionRunner.js) moves the checkout one day later in MiniHotel.
//
// globals/config autoExtendMode:
//   'off'      the bot only offers the night
//   'manual'   the owner extends the booking in MiniHotel and runs the sync; when
//              our data has the new checkout, the bot confirms to the guest
//   'approve'  the bot changes MiniHotel after the owner's tap
//   'auto'     the bot changes MiniHotel by itself
//
// MINIHOTEL_ON = false (owner, 29 Dec): MiniHotel's Cloudflare sign-in refuses the
// bot, so it never signs in, changes nothing there, and skips the daily login
// check; 'approve' and 'auto' count as 'manual'. To turn them back on: true here
// and AUTOMATIC_AVAILABLE in shared/stay-extensions.js.

const { ONE_NIGHT_OFFER_RE } = require('./extension');

const COLLECTION = 'stay_extensions';
const WAIT_MINUTES = 15;
const OFFER_VALID_MS = 24 * 60 * 60 * 1000;
const TBILISI_OFFSET_MS = 4 * 60 * 60 * 1000;

const MINIHOTEL_ON = false;
/** The mode in force. */
function extendMode(config, minihotelOn = MINIHOTEL_ON) {
  const mode = config?.autoExtendMode;
  if (mode === 'manual') return 'manual';
  if (!['approve', 'auto'].includes(mode)) return 'off';
  return minihotelOn ? mode : 'manual';
}
/** Manual mode: what the guest hears after agreeing (owner's wording, 29 Dec). */
const AGREED_TEXT = { en: "We'll confirm the extension as soon as we check the system.", ka: 'გახანგრძლივებას დაგიდასტურებთ, როგორც კი სისტემაში გადავამოწმებთ.' };
const isOfferText = (text) => ONE_NIGHT_OFFER_RE.test(String(text || ''));

// ---- What the guest answered ----------------------------------------------

const STRONG = ['yes', 'yeah', 'yep', 'yup', 'sure', 'of course', 'deal', 'agreed', 'we agree', 'i agree', "we'll take it", 'we will take it', "i'll take it", 'i will take it', 'we take it', 'i confirm', 'we confirm', 'confirmed', "let's do it", 'go ahead', "we'll stay", 'we will stay', "i'll stay", 'i will stay', 'we want it', 'i want it',
  'კი', 'დიახ', 'ჰო', 'რა თქმა უნდა', 'თანახმა ვარ', 'თანახმა ვართ', 'ვეთანხმებით', 'მაწყობს', 'გვაწყობს', 'დავრჩები', 'დავრჩებით', 'ვრჩები', 'ვრჩებით',
  'да', 'конечно', 'согласен', 'согласна', 'согласны', 'давайте', 'подходит', 'нам подходит'];
const WEAK = ['ok', 'okay', 'okey', 'okk', 'good', 'great', 'perfect', 'fine', 'super', 'sounds good', 'very good', 'that works', 'alright', 'all right', 'კარგი', 'კაი', 'ოკ', 'გასაგებია', 'ძალიან კარგი', 'хорошо', 'ок', 'отлично'];
const FILLER = ['please', 'thanks', 'thank you', 'thank you very much', 'thank you so much', 'many thanks', 'და', 'მადლობა', 'დიდი მადლობა', 'გმადლობთ', 'გმადლობ', 'გთხოვთ', 'спасибо', 'пожалуйста', 'спасибо большое'];
const phrases = (list) => list.map((p) => p.split(' ')).sort((a, b) => b.length - a.length);
const GROUPS = [['strong', phrases(STRONG)], ['weak', phrases(WEAK)], ['filler', phrases(FILLER)]];
const wordsOf = (text) => String(text || '').toLowerCase().replace(/[’`]/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);

/** The message as known phrases: { kinds: ['strong', ...], rest: true when a word is none of them }. */
function readAnswer(text) {
  const words = wordsOf(text);
  const kinds = [];
  let rest = false;
  for (let i = 0; i < words.length;) {
    let best = null;
    for (const [kind, list] of GROUPS) {
      const hit = list.find((p) => p.every((w, k) => words[i + k] === w));
      if (hit && (!best || hit.length > best.length)) best = { kind, length: hit.length };
    }
    kinds.push(best ? best.kind : 'other');
    if (!best) rest = true;
    i += best ? best.length : 1;
  }
  return { kinds, rest };
}

/**
 * 'yes' (a clear yes and nothing else), 'unsure' (perhaps: the owner decides), or null (not an answer to the offer).
 * weakIsYes: a plain "ok" counts too (manual mode, where the owner makes the change).
 */
function agreementIn(text, { weakIsYes = false } = {}) {
  const t = String(text || '');
  const { kinds, rest } = readAnswer(t);
  if (!kinds.length) return /👍|👌|✅|🙏/u.test(t) ? (weakIsYes ? 'yes' : 'unsure') : null;
  const clear = !rest && !/[?？]/.test(t);
  if (clear && (kinds.includes('strong') || (weakIsYes && kinds.includes('weak')))) return 'yes';
  const first = kinds.find((k) => k !== 'filler');
  return first === 'strong' || first === 'weak' ? 'unsure' : null;
}

/** Words that change nothing while the extension is running ("ok thanks"). */
const onlyThanks = (text) => !readAnswer(text).rest && !/[?？]/.test(String(text || ''));

// ---- What the owner wrote ----------------------------------------------------

const OWNER_RECENT_MS = 2 * 60 * 60 * 1000;
// The extension, the price or the dates. A voice message counts: it can't be read.
const OWNER_TOPIC_RE = new RegExp([
  '\\d\\s*(?:gel|lari)\\b|\\b(?:gel|lari|usd|eur|prices?|costs?|pay(?:ment|ing)?|paid|cash|discount|deal|extend\\w*|extension|(?<!good )nights?|dates?|check-?\\s?out)\\b|[₾$€]',
  '\\bstay (?:until|till|longer|more|one|another|extra)\\b|\\b(?:until|till)\\b',
  '\\b\\d{1,2}(?:st|nd|rd|th)?\\s*(?:of\\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\b|\\b(?:january|february|april|june|july|august|september|october|november|december)\\b|\\b\\d{1,2}[./](?:0?[1-9]|1[0-2])\\b',
  'ლარ|ფას|ღამ(?!ე\\s+მშვიდობ)|თარიღ|რიცხვ|გახანგრძლივ|დარჩ|დამატებით|გასვლ|ნაღდ|გადა(?:იხ|ხდ)|თანხ|იანვ|თებერვ|\\d\\s*მარტ|აპრილ|მაის|ივნის|ივლის|აგვისტ|სექტემბ|ოქტომბ|ნოემბ|დეკემბ',
  'цен|стоим|(?<!спокойной )ноч|дат[аыу]|продл|выезд|оплат|налич|скидк|лари|\\[audio\\]',
].join('|'), 'i');
// "It is extended" / "confirmed", not "we're checking the dates", "not extended yet" or "once it is extended".
const TOLD_RE = /\b(?:is|was|been|have|has|we've|we|i|i've|now|already|extension|stay)\s+(?:now\s+|already\s+|been\s+)?(?:extended|confirmed)\b|გახანგრძლივდა|გავახანგრძლივ|გაგრძელდა|დადასტურდა|დავადასტურ|продлен|продлил|подтвержден/i;
const NOT_TOLD_RE = /[?？]|\b(?:not|once|when|if|after|until it|as soon as|will|can't|cannot)\b[^.!]*\b(?:extended|confirmed)\b|(?:^|\s)(?:არ|ვერ|როცა|როგორც|თუ|не|если|когда)\s/i;
/** Manual mode: did the owner tell the guest that the stay is extended? A second message does no harm, silence does. */
const ownerTold = (text) => { const t = String(text || '').replace(/[’`]/g, "'"); return TOLD_RE.test(t) && !NOT_TOLD_RE.test(t); };
const msOf = (t) => (typeof t?.toDate === 'function' ? t.toDate() : new Date(t ?? NaN)).getTime();

/**
 * Does the owner have this chat in hand (owner, 21 Dec)? Only when they wrote in
 * it in the last 2 hours, or wrote about the extension, the price or the dates
 * during this stay. `messages` = the stay's chat.
 */
const ownerHandles = (messages, nowMs) => (messages || []).some((m) => m.role === 'owner' && (nowMs - msOf(m.timestamp) < OWNER_RECENT_MS || OWNER_TOPIC_RE.test(String(m.content || ''))));

// ---- Who can be extended automatically -------------------------------------

const REASONS = {
  no_form: 'the guest\'s booking is not matched to a check-in form',
  not_minihotel: 'the booking is not from MiniHotel',
  airbnb: 'it is an Airbnb booking',
  pinned_room: 'the room was pinned by hand',
  several_rooms: 'the booking has more than one room',
  checked_out: 'the guest already pressed "Checked out"',
  owner_wrote: 'you wrote in this chat in the last 2 hours, or about the extension, price or dates',
  booking_changed: 'the booking is not as it was when the night was offered',
  own_room_taken: 'their own room has another booking or a block that night',
  own_room_unknown: 'their own room could not be checked',
  too_late: 'it is already checkout time',
  unassigned_booking: 'a booking of the same category has no room yet',
  booking_not_found: 'the booking was not found in MiniHotel',
  invoice_issued: 'an invoice was already issued for the booking',
  agent_booking: 'the booking has a travel agent',
  guest_details: 'the booking has extra guest details in MiniHotel',
  room_not_available: 'MiniHotel says the room is not available',
  guest_wrote: 'the guest wrote again',
  switched_off: 'automatic extension is switched off',
  not_approved: 'it was not approved in time',
  not_extended: 'it was not extended before the checkout',
};
const reasonText = (reason) => REASONS[reason] || String(reason || 'unknown reason');

const day = (v) => String(v || '').slice(0, 10);
const isCancelled = (status) => ['CL', 'CANCELLED'].includes(String(status || '').toUpperCase());
/** 12:00 in Tbilisi on that day, in ms. */
const noonMs = (ymd) => Date.parse(`${ymd}T12:00:00Z`) - TBILISI_OFFSET_MS;

/**
 * May this stay be extended automatically? From our own data: { form,
 * reservation, sameNumber (every row of that booking number), bookings (every
 * booking with a checkout on or after the guest's), checkout, newCheckout,
 * ownerWrote, nowMs }. Returns { ok: true } or { ok: false, reason }.
 */
function eligibility({ form, reservation, sameNumber, bookings, checkout, newCheckout, ownerWrote, nowMs }) {
  const no = (reason) => ({ ok: false, reason });
  if (!form || !reservation) return no('no_form');
  if (reservation.syncSource !== 'minihotel_api') return no('not_minihotel');
  if (/airbnb/i.test(String(reservation.source || ''))) return no('airbnb');
  if (reservation.manualRoom) return no('pinned_room');
  if ((sameNumber || []).filter((r) => !isCancelled(r.status)).length !== 1 || (form.relatedReservationIds || []).some((id) => String(id).split('_')[0] !== String(reservation.reservationNumber))) return no('several_rooms');
  if (form.guestConfirmedCheckout) return no('checked_out');
  if (ownerWrote) return no('owner_wrote');
  if (isCancelled(reservation.status) || day(reservation.checkout) !== checkout) return no('booking_changed');
  if (nowMs >= noonMs(checkout)) return no('too_late');
  if (!Array.isArray(bookings)) return no('own_room_unknown');
  const taken = bookings.some((b) => b && !isCancelled(b.status) && b.roomCode === reservation.roomCode && day(b.checkin) < newCheckout && checkout < day(b.checkout));
  return taken ? no('own_room_taken') : { ok: true };
}

// ---- What the guest is told -------------------------------------------------

const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_KA_UNTIL = ['იანვრამდე', 'თებერვლამდე', 'მარტამდე', 'აპრილამდე', 'მაისამდე', 'ივნისამდე', 'ივლისამდე', 'აგვისტომდე', 'სექტემბრამდე', 'ოქტომბრამდე', 'ნოემბრამდე', 'დეკემბრამდე'];

/** The confirmation, only after everything was checked (the Georgian is the owner's own wording). */
function confirmationText({ newCheckout, price }, lang) {
  const d = Number(newCheckout.slice(8, 10));
  const m = Number(newCheckout.slice(5, 7)) - 1;
  if (lang === 'ka') return `თქვენი ჯავშანი გახანგრძლივდა ${d} ${MONTHS_KA_UNTIL[m]}. გთხოვთ თანხა დატოვოთ ბინაში გასვლის დღეს`;
  return `Your stay is extended until ${d} ${MONTHS_EN[m]}, checkout is at 12:00. Please leave ${price} GEL in cash in the apartment on your checkout day.`;
}

module.exports = {
  COLLECTION, WAIT_MINUTES, OFFER_VALID_MS, extendMode, MINIHOTEL_ON, AGREED_TEXT, ownerTold, isOfferText, agreementIn, onlyThanks, ownerHandles, eligibility, reasonText, noonMs, confirmationText,
};
