'use strict';
/**
 * The "room ready" WhatsApp (owner, 30 Dec 2026): only on the arrival day, 11:00 to 15:00 Tbilisi time.
 *   A Done pressed in those hours: sent at once (roomReadyNotification).
 *   A Done from before, or a form filled in after the Done: the 2-minute stayExtensionRunner sends it
 *   (runRoomReadyCheck), at 11:00 or when the form comes in.
 * Both go through sendRoomReady, which sends once per room and day.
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

/** The once-per-room-and-day claim of sendRoomReady. */
const claimKey = (roomCode, date) => `room_ready_${roomCode}_${date}`;

/** Sends the message for one room, once per room and day. Never throws on a failed send; a failed one is recorded, not repeated. */
async function sendRoomReady({ roomCode, date }, { log, findForm, alreadySent, claim, send, record }) {
  const form = await findForm(roomCode, date);
  if (!form) return log.log(`roomReadyNotification: no WA guest for ${roomCode} / ${date}`);
  const phone = String(form.contact || '').replace(/\D/g, '');
  if (!phone) return log.log(`roomReadyNotification: guest found but no phone for ${roomCode} / ${date}`);
  const name = form.name || 'Guest';
  // matchedReservationId may be "999000001_001": the reservation number is before the first _.
  const reservationNumber = String(form.matchedReservationId || '').trim().split('_')[0];
  if (!(await claim(claimKey(roomCode, date)))) return log.log(`roomReadyNotification: already handled for ${roomCode} / ${date}`);
  if (reservationNumber && await alreadySent(reservationNumber)) return log.log(`roomReadyNotification: already sent for ${roomCode} / ${date}`);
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
async function runRoomReadyCheck({ now, log, arrivals, mark, handled, form, room, send }) {
  const nowMs = now();
  if (!isRoomReadyHour(nowMs)) return;
  const date = tbilisiToday(nowMs);
  const rooms = new Set((await arrivals(date)).filter((r) => isLive(r) && r.roomCode && !isRoomReadyExcluded(r.roomCode)).map((r) => r.roomCode));
  for (const roomCode of rooms) {
    try {
      const m = await mark(roomCode, date);
      if (m?.done !== true || await handled(roomCode, date) || !(await form(roomCode, date))) continue;
      if (unitMarkedReady({ mark: m, room: await room(roomCode), date })) await send({ roomCode, date });
    } catch (err) {
      log.error(`room ready check: ${roomCode} failed:`, err?.message || err);
    }
  }
}

module.exports = { sendRoomReady, runRoomReadyCheck, unitMarkedReady, claimKey };
