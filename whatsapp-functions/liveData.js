'use strict';

// Live system data the bot may use to answer more accurately (read-only):
// - the guest's check-in page state (same rules as the guest page: check-in
//   hour, cleaned today/yesterday, manual unlock, admin lock, stay ended)
// - from 15:00 on the arrival day: whether the unit is marked cleaned
// - the next arrival in the same unit (for the owner's alert on a late
//   checkout or other escalation; never shown to the guest or the model)
// - service prices from the admin settings (airport transfer)
//
// Decisions (early check-in, late checkout, discounts, room changes) stay with
// the owner: this data only makes answers and alerts more accurate.
// Never reads door codes: the unit lookup selects only checkInTime.

const console = require('./logSafe'); // masks phones
const { computeGuestUnlock, parseCheckInHour } = require('./guestUnlock');
const { stayLabel } = require('./stayRules');
const { isRoomBlock, roomReservations } = require('./guestLookup');
const { unitMarkedReady } = require('./roomReadySender');

const TBILISI_OFFSET_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NEXT_ARRIVAL_WINDOW_DAYS = 30;

function tbilisiParts(nowMs) {
  const d = new Date(nowMs + TBILISI_OFFSET_MS);
  return { today: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const isCancelled = (s) => ['CL', 'CANCELLED'].includes(String(s || '').toUpperCase());
const dateOnly = (v) => String(v || '').slice(0, 10);

/**
 * The check-in page state for this guest, as the guest page computes it:
 * { unlocked, reason, label }, or null without a form.
 */
function checkinPageState({ form, reservation, checkInTime, hkDoneToday, hkDoneYesterday, nowMs }) {
  if (!form) return null;
  const { today, hour } = tbilisiParts(nowMs);
  const r = computeGuestUnlock({
    guest: form,
    arrivalDate: dateOnly(reservation?.checkin) || dateOnly(form.arrivalDate),
    checkoutDate: dateOnly(reservation?.checkout),
    cancelled: isCancelled(reservation?.status),
    checkInHour: parseCheckInHour(checkInTime),
    hkDone: hkDoneToday === true || hkDoneYesterday === true,
    today,
    hour,
    nowMs,
  });
  return { unlocked: r.unlocked, reason: r.reason, label: r.label };
}

const PAGE_REASON_TEXT = {
  hk_early: 'unlocked early because the unit is already cleaned',
  check_in_hour: 'unlocked, check-in time has passed',
  manual_unlock: 'unlocked by the host',
  mid_stay: 'unlocked (the guest is mid-stay)',
  hk_ready_wait_11: 'locked: the unit is cleaned, the page unlocks at 11:00',
  awaiting_hk_or_hour: 'locked: it unlocks at check-in time, or earlier once the unit is cleaned',
  before_arrival: 'locked: the arrival day has not come yet',
  stay_ended: 'locked: the stay has ended',
  cancelled: 'locked: the booking is cancelled',
  admin_disabled_until: 'locked by the host for now',
  admin_disabled_indefinite: 'locked by the host',
  blocked: 'locked by the host',
  no_arrival: 'locked: no arrival date known',
};

const READY_FROM_HOUR = 15;
const LATE_ARRIVAL_UNTIL_HOUR = 6; // a guest who arrives after midnight

/**
 * Whether "is our unit ready?" is answered from the cleaning mark: only from 15:00 on the arrival day until
 * 06:00 the next morning (owner, 30 Dec 2026). Before that the early check-in rules apply.
 */
function readyQuestionOpen(arrival, nowMs) {
  const { today, hour } = tbilisiParts(nowMs);
  if (!arrival) return false;
  return (today === arrival && hour >= READY_FROM_HOUR) || (today === addDays(arrival, 1) && hour < LATE_ARRIVAL_UNTIL_HOUR);
}

/** Guest-context lines for the live data (empty when nothing is known). */
function liveContextLines({ page, airportTransfer, unitReady }) {
  const lines = [];
  if (typeof unitReady === 'boolean') lines.push(`Unit cleaned and ready (read live from the cleaning list): ${unitReady ? 'yes' : 'no. So when the guest asks whether it is ready, or whether they can check in or go in now, never answer yes: send the holding reply of that scenario with [ESCALATE]'}`);
  if (page) {
    lines.push(`Check-in page unlocked right now (door code and instructions visible to the guest): ${page.unlocked ? 'yes' : 'no'} (${PAGE_REASON_TEXT[page.reason] || page.label})`);
  }
  if (airportTransfer && (airportTransfer.smallCarPrice || airportTransfer.largeCarPrice)) {
    const parts = [];
    if (airportTransfer.smallCarPrice) parts.push(`small car ${airportTransfer.smallCarPrice} GEL`);
    if (airportTransfer.largeCarPrice) parts.push(`large car ${airportTransfer.largeCarPrice} GEL`);
    lines.push(`Airport transfer prices (only if the guest asks the price): ${parts.join(', ')}${airportTransfer.maxGuestsPerCar ? `, up to ${airportTransfer.maxGuestsPerCar} guests per car` : ''}; booked on the check-in page under Services.`);
  }
  return lines;
}

/**
 * The earliest non-cancelled arrival in `roomCode` on or after `fromDate`
 * (within 30 days), other than `excludeReservation`. { date, sameDay } or null.
 * A "fake fake" block is not an arrival: the first one before the next arrival
 * is given as `blocked` { from, to } (date null when nobody arrives).
 */
function nextArrivalIn(reservations, { roomCode, fromDate, excludeReservation }) {
  const until = addDays(fromDate, NEXT_ARRIVAL_WINDOW_DAYS);
  const coming = (reservations || [])
    .filter((r) => r && r.roomCode === roomCode && !isCancelled(r.status) && String(r.reservationNumber || '') !== String(excludeReservation || ''))
    .map((r) => ({ from: dateOnly(r.checkin), to: dateOnly(r.checkout), block: isRoomBlock(r) }))
    .filter((r) => r.from && r.from >= fromDate && r.from <= until)
    .sort((a, b) => a.from.localeCompare(b.from));
  const next = coming.find((r) => !r.block);
  const block = coming.find((r) => r.block && (!next || r.from <= next.from));
  if (!next && !block) return null;
  return {
    date: next ? next.from : null,
    sameDay: !!next && next.from === fromDate,
    ...(block ? { blocked: { from: block.from, to: block.to } } : {}),
  };
}

/**
 * One line for the owner's alert: the whole stay with its length (Rule B: the
 * owner decides on a towel change or cleaning by it) and the next arrival in
 * the unit, e.g. "Stay 1 Nov to 6 Dec, 35 nights; next arrival in 7-2: none
 * in the next 30 days". `stay` is the whole stay (back-to-back bookings
 * together); without it, the booking's own dates.
 */
function ownerStayNote({ roomCode, reservation, stay, next }) {
  const whole = stay?.checkout ? stay : reservation;
  if (!roomCode || !whole?.checkout) return '';
  const nextText = next?.date ? `${next.date}${next.sameDay ? ' (same day as this checkout)' : ''}` : `none in the next ${NEXT_ARRIVAL_WINDOW_DAYS} days`;
  const label = stayLabel(whole);
  const stayText = label ? label.charAt(0).toUpperCase() + label.slice(1) : `Stay ${dateOnly(whole.checkin)} to ${dateOnly(whole.checkout)}`;
  const blockedText = next?.blocked ? `; blocked by you ${next.blocked.from} to ${next.blocked.to}` : '';
  return `${stayText}; next arrival in ${roomCode}: ${nextText}${blockedText}`;
}

/**
 * Reads the live data for one guest (read-only). Every part is optional: a
 * failed read just leaves that part out. Returns { page, airportTransfer, ownerNote },
 * and unitReady when it matters (readyQuestionOpen).
 */
async function loadLiveStay(db, { roomCode, form, reservation, stay, nowMs = Date.now(), log = console }) {
  const out = { page: null, airportTransfer: null, ownerNote: '' };
  const { today } = tbilisiParts(nowMs);
  const yesterday = addDays(today, -1);
  const aptId = String(form?.aptId || roomCode || '').trim();

  const tasks = [];
  if (form && aptId) {
    tasks.push((async () => {
      const [apt, hkToday, hkYesterday] = await Promise.all([
        // checkInTime only: door codes are never loaded.
        db.collection('checkin_apartments').where('__name__', '==', db.collection('checkin_apartments').doc(aptId)).select('checkInTime').get(),
        db.collection('hk_status').doc(`${aptId}_${today}`).get(),
        db.collection('hk_status').doc(`${aptId}_${yesterday}`).get(),
      ]);
      const hkDoneToday = hkToday.exists && hkToday.get('done') === true;
      const hkDoneYesterday = hkYesterday.exists && hkYesterday.get('done') === true;
      out.page = checkinPageState({
        form,
        reservation,
        checkInTime: apt.empty ? undefined : apt.docs[0].get('checkInTime'),
        hkDoneToday,
        hkDoneYesterday,
        nowMs,
      });
      // The whole stay's first day: a back-to-back booking is not an arrival.
      const arrival = dateOnly(stay?.checkin) || dateOnly(reservation?.checkin) || dateOnly(form.arrivalDate);
      if (readyQuestionOpen(arrival, nowMs)) {
        out.unitReady = false; // not known to be ready until shown
        const mark = (arrival === today ? hkToday : hkYesterday).data();
        if (mark?.done === true) out.unitReady = unitMarkedReady({ mark, room: await roomReservations(db, aptId), date: arrival });
      }
    })().catch((err) => log.warn(`liveData: check-in page state unavailable (${err?.message || err})`)));
  }
  tasks.push((async () => {
    const cfg = await db.collection('checkin_admin').where('__name__', '==', db.collection('checkin_admin').doc('config')).select('services').get();
    const services = cfg.empty ? [] : (cfg.docs[0].get('services') || []);
    const t = services.find((s) => s && s.id === 'airport_transfer');
    if (t) out.airportTransfer = { smallCarPrice: Number(t.smallCarPrice) || 0, largeCarPrice: Number(t.largeCarPrice) || 0, maxGuestsPerCar: Number(t.maxGuestsPerCar) || 0 };
  })().catch((err) => log.warn(`liveData: service prices unavailable (${err?.message || err})`)));
  if (roomCode && reservation?.checkout) {
    tasks.push((async () => {
      // The next arrival after the whole stay: the guest's own back-to-back bookings are not one.
      const end = dateOnly(stay?.checkout) || dateOnly(reservation.checkout);
      const snap = await db.collection('reservations').where('roomCode', '==', roomCode).get();
      const next = nextArrivalIn(snap.docs.map((d) => d.data()), { roomCode, fromDate: end, excludeReservation: reservation.reservationNumber });
      out.ownerNote = ownerStayNote({ roomCode, reservation, stay, next });
    })().catch((err) => log.warn(`liveData: next arrival unavailable (${err?.message || err})`)));
  }
  await Promise.all(tasks);
  return out;
}

/**
 * The check-in "already open" answer, upgraded by live data: the time-based
 * value from stayRules, or 'yes' when the guest's page is already unlocked
 * (e.g. cleaned early). Never downgrades a time-based 'yes'.
 */
function checkinOpenWithLiveData(timeBased, page) {
  if (page?.unlocked === true) return 'yes';
  return timeBased;
}

module.exports = {
  checkinPageState,
  liveContextLines,
  nextArrivalIn,
  ownerStayNote,
  loadLiveStay,
  checkinOpenWithLiveData,
  PAGE_REASON_TEXT,
};
