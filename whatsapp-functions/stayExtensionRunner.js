'use strict';

// The automatic one-night extension, step by step (owner, 21 Dec 2026). Every
// 2 minutes each open extension takes at most one step:
//
//   waiting_owner     manual mode: the owner extends in MiniHotel and runs the
//                     sync; confirmed when our data has the new checkout
//   agreed            the guest said yes; wait 15 minutes for the owner
//   waiting_approval  'approve' mode: checked, waits for the owner's tap
//   moving            the checkout is being moved in MiniHotel
//   moved             moved; checked again after 3.5 minutes
//   verified          still right; waits until our own system has the new date
//   confirming        the guest's message is going out
//   confirmed         the guest was told; watched until the new checkout
//   undoing           the old checkout is being put back
//   ends: done, undone, stopped (declined), owner (handed over), attention
//
// Rules: a state is claimed before anything is sent or saved, so a run that
// stops half way never repeats it. The guest hears nothing unless every check
// passed. Everything outside is given in `d`: { now, log, config, active,
// update, facts, minihotel, sendGuest, alert, health, alertLogin, cash,
// booking, minihotelOn }. An
// extension that stands gets a cash record (cashRecords.js); an undo closes it.

const { placeLabel } = require('./ownerAlert');
const { MINIHOTEL_ON, ownerTold, extendMode, eligibility, reasonText, onlyThanks, noonMs, confirmationText } = require('./stayExtension');
const { buildSavePayload, fingerprint, changedFields, liveCheck, overlaps, addDays } = require('./minihotel');

const VERIFY_AFTER_MS = 3.5 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000; // MiniHotel down before the change: how long to keep trying
const WATCH_EVERY_MS = 10 * 60 * 1000; // after the confirmation
const SYNC_LIMIT_MS = 40 * 60 * 1000; // our sync runs every 10 minutes
// A run lasts 5 minutes at most: a step younger than this may still be running somewhere else.
const RUN_LIMIT_MS = 6 * 60 * 1000;
const REMINDER_BEFORE_NOON_MS = 2 * 60 * 60 * 1000; // 10:00 on the checkout day
const PAGE_CLOSES_AFTER_NOON_MS = 8 * 60 * 60 * 1000; // 20:00
const ACTIVE = ['waiting_owner', 'agreed', 'waiting_approval', 'moving', 'moved', 'verified', 'confirming', 'confirmed', 'attention', 'undoing'];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDay = (ymd) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;
const departure = (b) => String(b.members?.[0]?.departure || b.departure || '').slice(0, 10);
const NOT_TOLD = 'The guest was not told anything.';

async function runExtensions(d) {
  let connection = null;
  const mh = () => (connection ||= d.minihotel());
  const [docs, config] = await Promise.all([d.active(), d.config()]);
  const minihotelOn = d.minihotelOn ?? MINIHOTEL_ON;
  const mode = extendMode(config, minihotelOn);
  if (minihotelOn && ['approve', 'auto'].includes(mode)) await checkLogin(d, mh).catch((err) => d.log.error(`stayExtension login check: ${err?.message || err}`));
  for (const x of docs) {
    try {
      await step(x, { ...d, mh, mode, minihotelOn });
    } catch (err) {
      d.log.error(`stayExtension ${x.id} (${x.status}): ${err?.message || err}`);
    }
  }
}

/** Once a day while the switch is on: does the MiniHotel login still work? Only reads. A failure is one alert a day. */
async function checkLogin(d, mh) {
  const now = d.now();
  const last = await d.health.get();
  if (last && now - last.checkedAtMs < (last.error ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000)) return;
  let error = null;
  const today = new Date(now + 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
  try { await mh().list(today, addDays(today, 1)); } catch (err) { error = String(err?.message || err); }
  d.log[error ? 'error' : 'log'](`stayExtension login check: ${error || 'ok'}`);
  const alertNow = !!error && !(last?.alertedAtMs && now - last.alertedAtMs < 24 * 60 * 60 * 1000);
  await d.health.set({ checkedAtMs: now, okAtMs: error ? last?.okAtMs || null : now, error, alertedAtMs: alertNow ? now : last?.alertedAtMs || null });
  if (alertNow) await d.alertLogin({ issue: `The bot cannot reach MiniHotel (${error}). Automatic extensions wait or come to you until it works again.` });
}

async function step(x, d) {
  const now = d.now();
  const place = placeLabel(x.roomCode);
  const live = { reservationNumber: x.reservationNumber, room: x.minihotelRoom, checkin: x.checkin, checkout: x.checkout, newCheckout: x.newCheckout };
  const to = async (status, patch = {}) => {
    // A tap this run has read is used up; one that came later stays for the next run.
    const next = { status, ...patch, ...(x.ownerAction ? { ownerAction: null, undoAskedAtMs: null } : {}) };
    const ok = await d.update(x.id, x.status, next);
    if (ok) { d.log.log(`stayExtension ${x.id}: ${x.status} -> ${status}`); Object.assign(x, next); }
    return ok;
  };
  const alert = (issue, urgent = false) => d.alert({ doc: x, issue, urgent });
  const asked = `The guest agreed to one extra night in ${place} (new checkout ${longDay(x.newCheckout)}, ${x.price} GEL cash)`;
  /** Nothing was changed: the owner takes it from here. */
  const handOver = async (reason, { urgent = false, why = reasonText(reason) } = {}) => {
    if (!(await to('owner', { reason: String(reason), closedAtMs: now }))) return;
    if (reason !== 'owner_wrote') await alert(`${asked}. The bot did not extend it: ${why}. Nothing was changed. ${NOT_TOLD} Please extend it yourself or answer the guest.`, urgent);
  };
  const attention = async (issue) => { if (await to('attention', { reason: issue, attentionAtMs: now })) await alert(issue, true); };
  const rows = async () => (await d.mh()).list(addDays(x.checkout, -2), addDays(x.newCheckout, 1));

  /** Our own data; '' when the extension may go on. */
  const ourReason = async () => {
    const f = await d.facts(x);
    if (f.ownerWrote) return 'owner_wrote';
    if (d.mode === 'off') return 'switched_off';
    if ((f.guestTexts || []).some((t) => !onlyThanks(t))) return 'guest_wrote';
    return eligibility({ ...f, checkout: x.checkout, newCheckout: x.newCheckout, nowMs: now }).reason || '';
  };
  /** MiniHotel itself, right now: { reason } or { booking }. */
  const theirAnswer = async () => {
    const m = d.mh();
    const booking = await m.booking(x.reservationNumber);
    const check = liveCheck(await rows(), booking, live);
    if (!check.ok) return { reason: check.reason };
    if (!(await m.roomAvailable({ arrival: x.checkin, departure: x.newCheckout, room: x.minihotelRoom, reservationNumber: x.reservationNumber }))) return { reason: 'room_not_available' };
    return { booking };
  };
  const checkBoth = async () => {
    const ours = await ourReason();
    if (ours) { await handOver(ours); return null; }
    let theirs;
    try {
      theirs = await theirAnswer();
    } catch (err) {
      d.log.error(`stayExtension ${x.id}: ${err?.message || err}`);
      const since = x.status === 'agreed' ? x.dueMs : (x.approvedAtMs || now);
      if (!x.approvedAtMs && x.status === 'waiting_approval') await d.update(x.id, x.status, { approvedAtMs: now });
      if (now - since >= RETRY_MS) await handOver('minihotel_down', { urgent: true, why: 'MiniHotel could not be reached' });
      return null;
    }
    if (theirs.reason) { await handOver(theirs.reason); return null; }
    return theirs.booking;
  };

  const move = async (booking) => {
    if (!(await to('moving', { before: fingerprint(booking), movingAtMs: now }))) return;
    let failed = null;
    try { await d.mh().save(x.reservationNumber, buildSavePayload(booking, x.newCheckout)); } catch (err) { failed = err; }
    if (failed) { d.log.error(`stayExtension ${x.id}: save: ${failed.message}`); await afterUnclearSave(); return; }
    await to('moved', { movedAtMs: d.now() });
  };
  /** The save gave an error, or a run stopped in the middle: MiniHotel says what happened. It is never sent again. */
  const afterUnclearSave = async () => {
    let now2;
    try { now2 = departure(await d.mh().booking(x.reservationNumber)); } catch {
      await attention(`${asked}. The change in MiniHotel gave an error and could not be checked: look at the booking now. ${NOT_TOLD}`);
      return;
    }
    if (now2 === x.newCheckout) await to('moved', { movedAtMs: d.now() });
    else if (now2 === x.checkout) await handOver('save_failed', { urgent: true, why: 'MiniHotel did not accept the change' });
    else await attention(`${asked}. The checkout in MiniHotel is now ${now2 || 'unknown'}: look at the booking now. ${NOT_TOLD}`);
  };

  /** Puts the old checkout back. `why` = what the owner reads. */
  const putBack = async (why, urgent) => {
    if (!(await to('undoing', { undoingAtMs: now, undoWhy: why, undoUrgent: urgent }))) return;
    await finishUndo(true);
  };
  const finishUndo = async (maySave) => {
    const failed = (what) => attention(`${place}: the bot could not put the checkout back to ${longDay(x.checkout)} (${what}). Change it in MiniHotel yourself.`);
    try {
      const m = d.mh();
      let b = await m.booking(x.reservationNumber);
      if (departure(b) === x.newCheckout && maySave) {
        await m.save(x.reservationNumber, buildSavePayload(b, x.checkout));
        b = await m.booking(x.reservationNumber);
      }
      if (departure(b) !== x.checkout) return await failed(`it is ${departure(b)} now`);
    } catch (err) {
      d.log.error(`stayExtension ${x.id}: undo: ${err?.message || err}`);
      return await failed('MiniHotel gave an error');
    }
    await d.cash.cancel(x);
    if (await to('undone', { closedAtMs: d.now() })) await alert(x.undoWhy, x.undoUrgent === true);
    return undefined;
  };
  /** Every check passed: the guest's message, once, then the owner's. */
  const confirmToGuest = async () => {
    if (!(await to('confirming', { confirmingAtMs: now }))) return undefined;
    const sent = await d.sendGuest(x, confirmationText(x, x.lang));
    if (!sent.ok) return attention(`${asked}. The stay is extended in MiniHotel, but the message did not reach the guest: please tell them.`);
    if (await to('confirmed', { confirmedAtMs: d.now() })) await alert(`The stay was extended by one night in ${place}. New checkout ${longDay(x.newCheckout)}. ${x.price} GEL cash to collect. The guest was told.`);
    return undefined;
  };
  const collision = `${place}: another booking has this room on the extra night. The checkout was put back to ${longDay(x.checkout)}. The guest was not told anything: please answer them.`;

  // The bot can't change MiniHotel now: nothing to undo, and an automatic one that has not started is the owner's.
  if (!d.minihotelOn) {
    if (x.ownerAction === 'undo') { await d.update(x.id, x.status, { ownerAction: null }); x.ownerAction = null; }
    if (['agreed', 'waiting_approval'].includes(x.status)) return handOver('switched_off');
  }
  if (x.ownerAction === 'undo' && ['moved', 'verified', 'confirmed', 'attention'].includes(x.status)) {
    const told = x.confirmedAtMs || x.status === 'confirmed';
    let current;
    try { current = departure(await d.mh().booking(x.reservationNumber)); } catch (err) {
      d.log.error(`stayExtension ${x.id}: undo: ${err?.message || err}`);
      if (!x.undoAskedAtMs) return d.update(x.id, x.status, { undoAskedAtMs: now });
      return now - x.undoAskedAtMs >= RETRY_MS ? attention(`${place}: not undone, MiniHotel could not be reached. Try again, or change the checkout back to ${longDay(x.checkout)} in MiniHotel yourself.`) : undefined;
    }
    if (current !== x.newCheckout && current !== x.checkout) {
      return attention(`${place}: not undone, because the checkout in MiniHotel is ${current} now (the bot had set ${x.newCheckout}). Change it in MiniHotel yourself.`);
    }
    return putBack(`${place}: Undone, the checkout is ${longDay(x.checkout)} again. ${told ? 'Tell the guest: they were told the stay is extended.' : NOT_TOLD}`, false);
  }

  const makeCashRecord = async () => { await d.cash.create(x); await d.update(x.id, x.status, { cashAtMs: now }); };
  const startedAtMs = { moving: x.movingAtMs, confirming: x.confirmingAtMs, undoing: x.undoingAtMs }[x.status];
  if (startedAtMs && now - startedAtMs < RUN_LIMIT_MS) return undefined;

  switch (x.status) {
    case 'waiting_owner': {
      if (x.ownerAction === 'decline') return to('stopped', { closedAtMs: now });
      const { checkout, ownerTexts } = await d.booking(x);
      if (checkout && checkout > x.newCheckout) return attention(`${asked}. Our system now has the checkout on ${longDay(checkout)}, not ${longDay(x.newCheckout)}, so the bot did not confirm it: please tell the guest yourself.`);
      if (checkout === x.newCheckout) {
        // The owner already told the guest: only the cash is followed from here.
        if (ownerTexts.some(ownerTold)) {
          if (await to('confirmed', { confirmedAtMs: now, toldByOwner: true })) await d.alert({ doc: x, pushOnly: true, issue: `${place} is extended to ${longDay(x.newCheckout)}. You already told the guest, so the bot did not write again. ${x.price} GEL cash to collect.` });
          return undefined;
        }
        return confirmToGuest();
      }
      const noon = noonMs(x.checkout);
      if (now >= noon + PAGE_CLOSES_AFTER_NOON_MS) return to('owner', { reason: 'not_extended', closedAtMs: now });
      const reminderAt = noon - REMINDER_BEFORE_NOON_MS;
      if (checkout && now >= reminderAt && x.agreedAtMs < reminderAt && !x.remindedAtMs && await d.update(x.id, x.status, { remindedAtMs: now })) {
        await d.alert({ doc: x, pushOnly: true, issue: `${place}: the guest's checkout is today at 12:00 and the extra night they agreed to is not extended yet (new checkout ${longDay(x.newCheckout)}, ${x.price} GEL cash). ${NOT_TOLD}` });
      }
      return undefined;
    }
    case 'agreed': {
      if (now < x.dueMs) return undefined;
      const booking = await checkBoth();
      if (!booking) return undefined;
      if (d.mode === 'auto') return move(booking);
      if (await to('waiting_approval', { askedAtMs: now })) await alert(`${asked}. The room is free in MiniHotel. Tap to approve, then the bot extends it and tells the guest.`);
      return undefined;
    }
    case 'waiting_approval': {
      if (x.ownerAction === 'decline') return to('stopped', { closedAtMs: now });
      if (now >= noonMs(x.checkout)) return handOver('not_approved');
      if (x.ownerAction !== 'approve') {
        const { ownerWrote } = await d.facts(x);
        return ownerWrote ? handOver('owner_wrote') : undefined;
      }
      const booking = await checkBoth();
      return booking ? move(booking) : undefined;
    }
    case 'moving': return afterUnclearSave();
    case 'moved': {
      if (now - x.movedAtMs < VERIFY_AFTER_MS) return undefined;
      let booking;
      let taken;
      try {
        booking = await d.mh().booking(x.reservationNumber);
        taken = overlaps(await rows(), live);
      } catch (err) {
        d.log.error(`stayExtension ${x.id}: ${err?.message || err}`);
        return now - x.movedAtMs > SYNC_LIMIT_MS ? attention(`${asked}. The checkout was moved, but MiniHotel could not be checked afterwards: look at the booking. ${NOT_TOLD}`) : undefined;
      }
      if (departure(booking) !== x.newCheckout) return attention(`${asked}. The checkout in MiniHotel is ${departure(booking)} again: look at the booking. ${NOT_TOLD}`);
      if (taken === 'own_room_taken') return putBack(collision, true);
      const changed = x.before ? changedFields(x.before, fingerprint(booking)) : [];
      if (changed.length) return attention(`${asked}. The checkout was moved, but something else in the booking changed too (${changed.join(', ')}): check it in MiniHotel. ${NOT_TOLD}`);
      return to('verified', { verifiedAtMs: now });
    }
    case 'verified': {
      const f = await d.facts(x);
      if (['CL', 'CANCELLED'].includes(String(f.reservation?.status || '').toUpperCase())) return attention(`${asked}. The checkout was moved, but the booking is cancelled now: look at it in MiniHotel. ${NOT_TOLD}`);
      if (String(f.reservation?.checkout || '').slice(0, 10) !== x.newCheckout) {
        return now - x.movedAtMs > SYNC_LIMIT_MS ? attention(`${asked}. The checkout was moved in MiniHotel, but our system still has the old date, so the guest's page would close. ${NOT_TOLD}`) : undefined;
      }
      const taken = (f.bookings || []).some((b) => b.reservationNumber !== x.reservationNumber && b.roomCode === x.roomCode && !['CL', 'CANCELLED'].includes(String(b.status || '').toUpperCase())
        && String(b.checkin).slice(0, 10) < x.newCheckout && x.checkout < String(b.checkout).slice(0, 10));
      if (taken) return putBack(collision, true);
      if (f.form?.guestConfirmedCheckout) return attention(`${asked}. The checkout was moved, but the guest pressed "Checked out", so their page stays closed. ${NOT_TOLD}`);
      if (f.ownerWrote || (f.guestTexts || []).some((t) => !onlyThanks(t))) return attention(`${asked}. The checkout was moved, but then ${f.ownerWrote ? 'you' : 'the guest'} wrote in the chat, so the bot did not confirm it: undo it or tell the guest yourself.`);
      return confirmToGuest();
    }
    case 'confirming': return attention(`${asked}. The stay is extended in MiniHotel, but the bot stopped while telling the guest: check the chat.`);
    case 'undoing': return finishUndo(false);
    case 'confirmed': {
      if (!x.cashAtMs) await makeCashRecord();
      if (now >= noonMs(x.newCheckout)) return to('done', { closedAtMs: now });
      if (now - (x.watchedAtMs || 0) < WATCH_EVERY_MS) return undefined;
      await d.update(x.id, x.status, { watchedAtMs: now });
      const { reservation } = await d.facts(x);
      if (String(reservation?.checkout || '').slice(0, 10) === x.checkout) return attention(`${place}: the checkout is ${longDay(x.checkout)} again, but the guest was told ${longDay(x.newCheckout)}. A Booking.com update may have changed it: check MiniHotel.`);
      return undefined;
    }
    case 'attention': {
      // Extended, though the guest was not told by the bot: the cash is due when the new checkout stands.
      if (x.movedAtMs && !x.cashAtMs && (now >= noonMs(x.newCheckout) || now - (x.watchedAtMs || 0) >= WATCH_EVERY_MS)) {
        await d.update(x.id, x.status, { watchedAtMs: now });
        if (String((await d.facts(x)).reservation?.checkout || '').slice(0, 10) >= x.newCheckout) await makeCashRecord();
      }
      return now >= noonMs(x.newCheckout) ? to('done', { closedAtMs: now }) : undefined;
    }
    default: return undefined;
  }
}

module.exports = { runExtensions, ACTIVE };
