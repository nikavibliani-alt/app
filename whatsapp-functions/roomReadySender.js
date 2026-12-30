'use strict';
/**
 * The "room ready" WhatsApp (owner, 30 Dec 2026): only on the arrival day, 11:00 to 15:00 Tbilisi time.
 *   A Done pressed in those hours: sent at once (roomReadyNotification).
 *   A Done from before, or a form filled in after the Done: the 2-minute stayExtensionRunner sends it
 *   (runRoomReadyCheck), at 11:00 or when the form comes in.
 * Both go through sendRoomReady, which sends once per room and day, only to the guest of a live booking that
 * arrives there that day, and only when MiniHotel confirmed that booking in the last 6 hours (else the owner gets
 * a push). whatsapp_checkin_ready.py applies the same rules.
 */
const { tbilisiToday, isRoomReadyExcluded, isRoomReadyHour } = require('./roomReadyDate');
const { isRoomBlock } = require('./guestLookup');

const TBILISI_OFFSET_MS = 4 * 3600 * 1000;
const dateOnly = (v) => String(v || '').slice(0, 10);
const isLive = (r) => !!r && !['CL', 'CANCELLED'].includes(String(r.status || '').toUpperCase()) && !isRoomBlock(r);

/**
 * Is the unit really ready for the guest who arrives on `date`? mark: hk_status/{room}_{date}. Done also
 * marks the room's next arrival day (arrivalMirror); when somebody slept there the night before `date`,
 * that older mark says nothing any more and only a press made on the day itself counts.
 * room: every reservation of that room.
 */
function unitMarkedReady({ mark, room, date }) {
  if (mark?.done !== true) return false;
  if (!(room || []).some((r) => isLive(r) && dateOnly(r.checkin) < date && dateOnly(r.checkout) >= date)) return true;
  const pressedAt = mark.updatedAt?.toMillis?.() ?? NaN;
  return mark.arrivalMirror !== true && pressedAt >= Date.parse(`${date}T00:00:00Z`) - TBILISI_OFFSET_MS;
}

/** The once-per-room-and-day claims: the guest's message, and the push about old booking data. */
const claimKey = (roomCode, date) => `room_ready_${roomCode}_${date}`;
const staleKey = (roomCode, date) => `room_ready_stale_${roomCode}_${date}`;

/** "009000001_001" (a room of a booking, a form's matchedReservationId) -> "009000001". */
const baseNumber = (v) => String(v || '').trim().split('_')[0];

/**
 * The WhatsApp form whose own booking is live and arrives in this room on `date`: { form, booking } or null. A
 * cancelled guest's old form stays on the same room and day (30 Dec 2026: such a guest got the message).
 */
function arrivingGuest({ forms, arrivals, roomCode, date }) {
  const live = (arrivals || []).filter((r) => isLive(r) && r.roomCode === roomCode && dateOnly(r.checkin) === date);
  for (const form of forms || []) {
    const number = baseNumber(form.matchedReservationId);
    const booking = number && live.find((r) => baseNumber(r.reservationNumber) === number);
    if (booking) return { form, booking };
  }
  return null;
}

// Every sync writes syncedAt on every live booking, so this is when MiniHotel last confirmed the booking.
const MAX_DATA_AGE_MS = 6 * 3600 * 1000;
const dataAge = (booking, nowMs) => nowMs - (booking.syncedAt?.toMillis?.() ?? NaN);
const isStale = (booking, nowMs) => !(dataAge(booking, nowMs) <= MAX_DATA_AGE_MS);

/** Sends the message for one room, once per room and day. Never throws on a failed send; a failed one is recorded, not repeated. */
async function sendRoomReady({ roomCode, date }, { now, log, forms, arrivals, alreadySent, claim, send, push, record }) {
  const found = arrivingGuest({ forms: await forms(roomCode, date), arrivals: await arrivals(date), roomCode, date });
  if (!found) return log.log(`roomReadyNotification: no WhatsApp form of a live booking for ${roomCode} / ${date}`);
  const { form, booking } = found;
  const phone = String(form.contact || '').replace(/\D/g, '');
  if (!phone) return log.log(`roomReadyNotification: guest found but no phone for ${roomCode} / ${date}`);
  const name = form.name || 'Guest';
  const reservationNumber = baseNumber(form.matchedReservationId);
  if (isStale(booking, now())) {
    if (await alreadySent(reservationNumber) || !(await claim(staleKey(roomCode, date)))) return undefined;
    const hours = Math.floor(dataAge(booking, now()) / 3600000);
    log.log(`roomReadyNotification: not sent, old booking data, the owner is told (${roomCode} / ${date})`);
    return push({ roomCode, date, body: `${roomCode} is ready, booking data ${Number.isFinite(hours) ? `is ${hours} hours old` : 'has no sync time'}, check MiniHotel` });
  }
  if (!(await claim(claimKey(roomCode, date)))) return log.log(`roomReadyNotification: already handled for ${roomCode} / ${date}`);
  if (await alreadySent(reservationNumber)) return log.log(`roomReadyNotification: already sent for ${roomCode} / ${date}`);
  const base = { reservationNumber, guestName: name, phone };
  let data;
  try {
    data = await send({ to: phone, firstName: String(name).trim().split(/\s+/)[0] || 'Guest' });
  } catch (err) {
    log.error(`roomReadyNotification: fetch failed for ${roomCode} / ${date}:`, err?.message || err);
  }
  if (data?.messages) {
    await record({ ...base, status: 'sent', metaMessageId: data.messages[0]?.id || '' });
    return log.log(`roomReadyNotification: sent for ${roomCode} / ${date}`);
  }
  if (data) log.error(`roomReadyNotification: Meta error for ${roomCode} / ${date}: ${data.error?.code || 'unknown'}`);
  return record({ ...base, status: 'failed' });
}

/**
 * Every 2 minutes from 11:00 to 14:59: today's arrivals whose unit is marked ready and whose form is in, not told
 * yet. Reads nothing at any other hour.
 */
async function runRoomReadyCheck({ now, log, arrivals, mark, handled, forms, room, send }) {
  const nowMs = now();
  if (!isRoomReadyHour(nowMs)) return;
  const date = tbilisiToday(nowMs);
  const today = await arrivals(date);
  const rooms = new Set(today.filter((r) => isLive(r) && r.roomCode && !isRoomReadyExcluded(r.roomCode)).map((r) => r.roomCode));
  for (const roomCode of rooms) {
    try {
      const m = await mark(roomCode, date);
      if (m?.done !== true || await handled(claimKey(roomCode, date))) continue;
      const found = arrivingGuest({ forms: await forms(roomCode, date), arrivals: today, roomCode, date });
      if (!found || (isStale(found.booking, nowMs) && await handled(staleKey(roomCode, date)))) continue;
      if (unitMarkedReady({ mark: m, room: await room(roomCode), date })) await send({ roomCode, date });
    } catch (err) {
      log.error(`room ready check: ${roomCode} failed:`, err?.message || err);
    }
  }
}

module.exports = { sendRoomReady, runRoomReadyCheck, unitMarkedReady, arrivingGuest };
