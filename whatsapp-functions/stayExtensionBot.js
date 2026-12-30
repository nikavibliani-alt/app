'use strict';

// The bot's side of the automatic one-night extension (stayExtension.js has the
// rules, stayExtensionRunner.js the steps in MiniHotel):
//   recordOffer      after the cash offer reached the guest
//   handleAgreement  the guest's answer to it, before the model is called
//   loadFacts        our own data for the runner
// Nothing here runs while globals/config autoExtendMode is off.

const { bookingsFrom } = require('./guestLookup');
const { HOLDING_LINE } = require('./replyGuards');
const { placeLabel } = require('./ownerAlert');
const { COLLECTION, WAIT_MINUTES, OFFER_VALID_MS, AGREED_TEXT, isOfferText, agreementIn, ownerHandles, eligibility, reasonText, noonMs } = require('./stayExtension');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (ymd) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;
const tbilisiTime = (ms) => new Date(ms + 4 * 60 * 60 * 1000).toISOString().slice(11, 16);
const rowsOf = (snap) => snap.docs.map((d) => d.data());

/** Every row of one booking number (a booking with several rooms has several). */
const sameNumberRows = async (db, number) => rowsOf(await db.collection('reservations').where('reservationNumber', '==', number).get());

/** Remembers the offer the guest just got. One document per booking and night; one that is already running is left alone. */
async function recordOffer(db, { phone, lang, guestName, reservation, offer, nowMs }) {
  if (!reservation?.reservationNumber || !offer) return false;
  const ref = db.collection(COLLECTION).doc(`${reservation.reservationNumber}_${offer.checkout}`);
  await db.runTransaction(async (tx) => {
    const now = await tx.get(ref);
    if (now.exists && !['offered', 'owner', 'stopped', 'undone'].includes(now.data().status)) return;
    tx.set(ref, {
      status: 'offered', phone, lang, guestName, reservationNumber: reservation.reservationNumber, roomCode: reservation.roomCode || '', minihotelRoom: reservation.minihotelRoom || '',
      checkin: String(reservation.checkin || '').slice(0, 10), ...offer, offeredAtMs: nowMs,
    });
  });
  return true;
}

/** This phone's newest open offer, or null. */
async function openOffer(db, phone, nowMs) {
  const snap = await db.collection(COLLECTION).where('phone', '==', phone).where('status', '==', 'offered').get();
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }))
    .filter((o) => nowMs - o.offeredAtMs < OFFER_VALID_MS && nowMs < noonMs(o.checkout))
    .sort((a, b) => b.offeredAtMs - a.offeredAtMs)[0] || null;
}

/**
 * The guest's message, when a one-night offer is open. True = answered here (or
 * replaced by a newer message), false = the normal reply goes on. Only a clear
 * yes straight after the offer counts; anything that may be a yes is one alert.
 */
async function handleAgreement({ db, mode, phone, guestText, recentNewestFirst, nowMs, lastMessageMs, findGuest, stillCurrent, send, finish, alert, log }) {
  const manual = mode === 'manual';
  if (!agreementIn(guestText)) return false;
  const offer = await openOffer(db, phone, nowMs);
  if (!offer) return false;
  const ref = db.collection(COLLECTION).doc(offer.id);
  const what = `one extra night in ${placeLabel(offer.roomCode)} (new checkout ${dayLabel(offer.newCheckout)}), ${offer.price} GEL cash`;
  const lastFromUs = (recentNewestFirst || []).find((m) => m.role !== 'user');
  // A plain "ok" is a yes only to the offer itself, not to another message of the owner.
  const answer = agreementIn(guestText, { weakIsYes: manual && lastFromUs?.role === 'assistant' });
  const straightAfter = lastFromUs?.role === 'owner' || (lastFromUs?.role === 'assistant' && isOfferText(lastFromUs.content));

  if (answer === 'unsure' || !straightAfter) {
    if (!offer.unsureAtMs) {
      await ref.update({ unsureAtMs: nowMs });
      await alert({ doc: offer, ...(manual ? { pushOnly: true } : {}), issue: `The guest may have agreed to ${what}. The bot does not extend it by itself: answer the guest or extend it yourself. Guest wrote: ${guestText}` });
    }
    return false;
  }

  if (manual) return agreedManual({ db, ref, offer, nowMs, lastMessageMs, stillCurrent, send, finish, alert, log });

  const guest = await findGuest();
  const { reservation = null, form = null } = guest || {};
  const same = reservation?.reservationNumber === offer.reservationNumber && guest?.stayEnd === offer.checkout;
  const check = reservation && !same ? { ok: false, reason: 'booking_changed' } : eligibility({
    form,
    reservation,
    sameNumber: await sameNumberRows(db, offer.reservationNumber),
    bookings: await bookingsFrom(db, offer.checkout).catch(() => null),
    checkout: offer.checkout,
    newCheckout: offer.newCheckout,
    ownerWrote: ownerHandles(recentNewestFirst, nowMs),
    nowMs,
  });

  if (!(await stillCurrent())) return true; // the guest wrote again or the owner answered: that run decides
  const dueMs = lastMessageMs + WAIT_MINUTES * 60 * 1000;
  const claimed = await db.runTransaction(async (tx) => {
    const now = await tx.get(ref);
    if (!now.exists || now.data().status !== 'offered') return false;
    tx.update(ref, check.ok ? { status: 'agreed', agreedAtMs: lastMessageMs, dueMs } : { status: 'owner', reason: check.reason, closedAtMs: nowMs });
    return true;
  });
  if (!claimed) return false;
  log.log(`stayExtension ${offer.id}: offered -> ${check.ok ? 'agreed' : `owner (${check.reason})`}`);

  const sent = await send(HOLDING_LINE[offer.lang === 'ka' ? 'ka' : 'en']);
  await finish();
  if (!sent.ok) {
    await ref.update({ status: 'owner', reason: 'not_sent', closedAtMs: nowMs });
    await alert({ doc: offer, urgent: true, issue: `The guest agreed to ${what}, but the bot's reply did not reach the guest. The bot does not extend it: please extend it yourself and answer the guest.` });
    return true;
  }
  const next = mode === 'auto' ? `The bot extends it at ${tbilisiTime(dueMs)} unless you write in the chat.` : `The bot checks the room and asks for your tap at ${tbilisiTime(dueMs)}, unless you write in the chat.`;
  await alert({ doc: offer, issue: `The guest agreed to ${what}. ${check.ok ? next : `The bot does not extend it: ${reasonText(check.reason)}. Please extend it yourself and answer the guest.`}` });
  return true;
}

/** A booking found without a form has its room in small letters (bookingLookup.js). */
const sameRoom = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const cancelled = (status) => ['CL', 'CANCELLED'].includes(String(status || '').toUpperCase());

/**
 * Manual mode (owner, 29 Dec): the guest hears that we'll confirm after checking,
 * the owner gets one push, and the runner waits for the sync to show the new
 * checkout. A booking the sync can't show is left to the owner to confirm.
 */
async function agreedManual({ db, ref, offer, nowMs, lastMessageMs, stillCurrent, send, finish, alert, log }) {
  const rows = (await sameNumberRows(db, offer.reservationNumber)).filter((r) => !cancelled(r.status));
  const booking = rows.find((r) => sameRoom(r.roomCode, offer.roomCode));
  const canConfirm = !!booking && booking.syncSource === 'minihotel_api' && String(booking.checkout || '').slice(0, 10) === offer.checkout;
  if (!(await stillCurrent())) return true;
  const claimed = await db.runTransaction(async (tx) => {
    const now = await tx.get(ref);
    if (!now.exists || now.data().status !== 'offered') return false;
    tx.update(ref, canConfirm ? { status: 'waiting_owner', agreedAtMs: lastMessageMs } : { status: 'owner', reason: 'booking_changed', agreedAtMs: lastMessageMs, closedAtMs: nowMs });
    return true;
  });
  if (!claimed) return false;
  log.log(`stayExtension ${offer.id}: offered -> ${canConfirm ? 'waiting_owner' : 'owner'}`);
  const sent = await send(AGREED_TEXT[offer.lang === 'ka' ? 'ka' : 'en']);
  await finish();
  const next = canConfirm ? 'Extend it in MiniHotel and run the sync, then the bot confirms to the guest.' : "The bot can't confirm this one: please tell the guest yourself.";
  const lines = [
    `${placeLabel(offer.roomCode)}, checkout ${dayLabel(offer.checkout)} to ${dayLabel(offer.newCheckout)}, ${offer.price} GEL cash. The guest agreed.`,
    ...(offer.roomNote ? [offer.roomNote] : []),
    next,
    ...(sent.ok ? [] : ["The bot's reply did not reach the guest."]),
    ...(rows.length > 1 ? ['This booking has more than one room.'] : []),
  ];
  await alert({ doc: offer, pushOnly: true, maxLength: 400, issue: lines.join(' ') });
  return true;
}

/**
 * Manual mode, while waiting for the sync: { checkout (of the booking in our data
 * now, null when it is gone), ownerTexts (what the owner wrote since the yes) }.
 */
async function loadBooking(db, x) {
  const rows = (await sameNumberRows(db, x.reservationNumber)).filter((r) => !cancelled(r.status));
  // Its own room, or the only one: the owner may have moved the guest.
  const booking = rows.find((r) => sameRoom(r.roomCode, x.roomCode)) || (rows.length === 1 ? rows[0] : null);
  const owner = await db.collection('whatsapp_conversations').doc(x.phone).collection('messages').where('role', '==', 'owner').where('timestamp', '>=', new Date(x.agreedAtMs)).get();
  return { checkout: booking ? String(booking.checkout || '').slice(0, 10) : null, ownerTexts: rowsOf(owner).map((m) => String(m.content || '')) };
}

/** Our own data for one extension, read fresh: { form, reservation, sameNumber, bookings, ownerWrote, guestTexts }. */
async function loadFacts(db, x, findGuest) {
  const messages = db.collection('whatsapp_conversations').doc(x.phone).collection('messages');
  const [guest, sameNumber, bookings, owner, user] = await Promise.all([
    findGuest(x.phone),
    sameNumberRows(db, x.reservationNumber),
    bookingsFrom(db, x.checkout).catch(() => null),
    // Since the guest's yes: any message of the owner. Earlier ones were judged when the guest agreed.
    messages.where('role', '==', 'owner').where('timestamp', '>=', new Date(x.agreedAtMs || x.offeredAtMs)).get(),
    messages.where('role', '==', 'user').where('timestamp', '>=', new Date((x.agreedAtMs || x.offeredAtMs) + 1)).get(),
  ]);
  // The offer's own booking, also when a newer booking of this phone is found first.
  const reservation = sameNumber.find((r) => r.roomCode === x.roomCode) || null;
  const form = guest?.reservation?.reservationNumber === x.reservationNumber ? guest.form : null;
  return { form, reservation, sameNumber, bookings, ownerWrote: owner.docs.length > 0, guestTexts: rowsOf(user).map((m) => String(m.content || '')) };
}

module.exports = { sameNumberRows, recordOffer, handleAgreement, loadFacts, loadBooking };
