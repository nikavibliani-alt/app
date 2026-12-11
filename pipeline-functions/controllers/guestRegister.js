'use strict';
/**
 * GuestRegister — sole writer of new primary guest docs (guestToken IDs).
 *
 * Uses existing collections:
 *   checkin_guests/{guestToken} — create / merge profile (never room_* date IDs for primary)
 *   reservations — read-only (validates match; never writes roomCode)
 *
 * Room comes from reservation.roomCode — never invented here.
 * Room moves later go through RoomAssignment only.
 */

const { generateGuestToken, buildGuestLink, isLikelyGuestToken } = require('../lib/guest-token');
const { runGuestUnlock } = require('./guestUnlock');
const { passportPath } = require('../lib/passport-path');
const M = require('../lib/guest-match');
const proofLib = require('../lib/guest-proof');
const crypto = require('crypto');
const G = require('../lib/search-guard');
const { tbilisiToday } = require('../lib/guest-unlock');

/** The signed proof from the find step: valid, unexpired, and listing this booking's base number. */
function proofPayload(ctx, params) {
  if (typeof ctx.verifyProof !== 'function') return null; // fail closed
  const token = typeof params.proof === 'string' ? params.proof.slice(0, 2000) : '';
  const payload = token ? ctx.verifyProof(token) : null;
  return payload && Array.isArray(payload.bases) ? payload : null;
}

function proofCovers(payload, reservation) {
  const base = M.reservationBaseNum(String(reservation.reservationNumber || reservation.id || '').trim());
  return !!(payload && base && payload.bases.includes(base));
}

const FORBIDDEN = { ok: false, errorCode: 'FORBIDDEN', message: 'Booking not verified. Please search for your booking again.' };

function pickProfile(payload) {
  const p = payload.profile || payload;
  return {
    name: p.name || '',
    nameRoman: p.nameRoman || p.name || '',
    guests: p.guests ?? null,
    nationality: p.nationality || '',
    contact: p.contact || '',
    contactType: p.contactType || '',
    passportUrl: passportPath(p.passportUrl),   // only a file uploaded through passportUpload; never a web address
    passportScanResult: {},   // only the admin's Approve/Reject ever sets this; the guest cannot send it
    passportSkipped: p.passportSkipped === true,
    skipReason: p.skipReason || '',
    arrivalDate: p.arrivalDate || '',
    checkoutDate: p.checkoutDate || '',
    expectedCheckInWindow: p.expectedCheckInWindow || p.expectedCheckInTime || '',
    expectedCheckInTime: p.expectedCheckInTime || p.expectedCheckInWindow || '',
  };
}

function reservationDates(res) {
  return {
    checkin: res.checkin || res.checkIn || '',
    checkout: res.checkout || res.checkOut || '',
  };
}

function isActiveReservation(res) {
  return String(res.status || '').toUpperCase() !== 'CANCELLED';
}

/** Every attempt counts, per visitor and per booking. If it cannot be counted it is refused. */
async function overLimit(ctx, params, meta) {
  const base = M.reservationBaseNum(String(params.reservationId || params.guestToken || '?').slice(0, 80));
  try {
    const ticket = await G.take(ctx, [['regip', meta.ip || '?'], ['regbk', base]], crypto.randomBytes(8).toString('hex'), Date.now());
    return !!ticket.closed;
  } catch (e) {
    console.error('[guestRegister] limit unavailable:', e && e.message);
    return true;
  }
}

async function runGuestRegister(ctx, params, meta = {}) {
  const mode = (params.mode || 'register_primary').toLowerCase();
  const actor = params.actor || 'guest';
  const input = { mode, reservationId: params.reservationId || null, actor };

  if (await overLimit(ctx, params, meta)) return { ok: false, errorCode: 'RATE_LIMITED', message: 'Too many attempts. Please wait a few minutes.' };

  try {
    if (mode === 'register_companion' || params.companion === true) {
      return await registerCompanion(ctx, params, input);
    }
    if (mode === 'update_profile') {
      return await updateProfile(ctx, params, input);
    }
    return await registerPrimary(ctx, params, input);
  } catch (err) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: mode,
      status: 'error',
      message: err.message || String(err),
      input,
    });
    return { ok: false, errorCode: 'INTERNAL', message: err.message || 'GuestRegister failed' };
  }
}

async function registerPrimary(ctx, params, input) {
  const actor = params.actor || input.actor || 'guest';
  const reservationId = params.reservationId;
  if (!reservationId) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_primary',
      status: 'error',
      message: 'reservationId is required',
      input,
    });
    return { ok: false, errorCode: 'BAD_REQUEST', message: 'reservationId is required' };
  }

  const payload = proofPayload(ctx, params);
  if (!payload) {
    await ctx.logRun({ controller: 'GuestRegister', action: 'register_primary', status: 'error', message: 'Missing or invalid proof', input });
    return FORBIDDEN;
  }

  const reservation = await ctx.getReservation(reservationId);
  if (!reservation) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_primary',
      status: 'error',
      message: 'Reservation not found',
      input,
    });
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Reservation not found' };
  }
  if (!proofCovers(payload, reservation)) {
    await ctx.logRun({ controller: 'GuestRegister', action: 'register_primary', status: 'error', message: 'Proof does not cover this booking', input });
    return FORBIDDEN;
  }
  if (!isActiveReservation(reservation)) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_primary',
      status: 'error',
      message: 'Reservation is cancelled',
      input,
    });
    return { ok: false, errorCode: 'INACTIVE', message: 'Reservation is cancelled' };
  }

  const profile = pickProfile(params);
  const roomCode = reservation.roomCode || reservation.room || '';
  if (!roomCode) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_primary',
      status: 'error',
      message: 'Reservation has no room — cannot register',
      input,
    });
    return { ok: false, errorCode: 'NO_ROOM', message: 'Reservation has no room assigned yet' };
  }

  const dates = reservationDates(reservation);
  const arrivalDate = profile.arrivalDate || dates.checkin;
  const checkoutDate = profile.checkoutDate || dates.checkout;

  // The server chooses the record, never the caller. One that already exists opens only after a search by NAME
  // (or to someone who already holds its key).
  const existing = await ctx.findPrimaryGuestForReservation(reservationId, reservation.reservationNumber);
  if (existing && !payload.byName && params.guestToken !== existing.id) {
    await ctx.logRun({ controller: 'GuestRegister', action: 'register_primary', status: 'error', message: 'Already registered', input });
    return { ok: false, errorCode: 'ALREADY_REGISTERED', message: 'This booking is already checked in. Open your personal link, or message us on WhatsApp.' };
  }
  const guestToken = existing ? existing.id : generateGuestToken();

  const guestLinkBase = params.guestLinkBase || '';
  const guestLink = buildGuestLink(guestLinkBase, guestToken) || null;

  // Airbnb verifies its guests itself: no passport needed. Booking/Expedia/direct still must upload one.
  const isAirbnb = String(reservation.source || '').toLowerCase() === 'airbnb';
  if (!profile.passportUrl && !isAirbnb) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_primary',
      status: 'error',
      message: 'passportUrl is required for primary registration',
      input,
    });
    return { ok: false, errorCode: 'BAD_REQUEST', message: 'passportUrl is required' };
  }

  const doc = {
    aptId: roomCode,
    ...profile,
    arrivalDate,
    checkoutDate,
    matchedReservationId: reservationId,
    manualUnlock: false,
    companionGuest: false,
    isPrimaryGuest: true,
    guestLink,
    linkedReservationNumber: null,
    registeredBy: actor,
  };
  if (!profile.passportUrl && isAirbnb) {
    doc.passportSkipped = true;
    doc.skipReason = 'airbnb';
  } else {
    delete doc.skipReason;
  }

  const existed = await ctx.getGuest(guestToken);
  await ctx.saveGuest(guestToken, doc, { isCreate: !existed });

  if (ctx.runGuestUnlock) {
    await ctx.runGuestUnlock({ guestId: guestToken, actor: 'GuestRegister' });
  }

  await ctx.logRun({
    controller: 'GuestRegister',
    action: 'register_primary',
    status: 'ok',
    message: existed ? `Updated guest ${guestToken}` : `Created guest ${guestToken}`,
    input: { ...input, guestToken, roomCode },
    output: { guestToken, guestLink, aptId: roomCode, matchedReservationId: reservationId },
  });

  return {
    ok: true,
    errorCode: existed ? 'UPDATED' : 'CREATED',
    message: existed ? 'Registration updated' : 'Registration complete',
    data: { guestToken, guestLink, aptId: roomCode, matchedReservationId: reservationId },
  };
}

async function registerCompanion(ctx, params, input) {
  const payload = proofPayload(ctx, params);
  if (!payload) {
    await ctx.logRun({ controller: 'GuestRegister', action: 'register_companion', status: 'error', message: 'Missing or invalid proof', input });
    return FORBIDDEN;
  }
  const reservationId = params.reservationId;
  let reservation = reservationId ? await ctx.getReservation(reservationId) : null;

  if (!reservation && params.reservationNumber) {
    reservation = await ctx.findReservationByNumber(params.reservationNumber);
  }
  if (!reservation) {
    await ctx.logRun({
      controller: 'GuestRegister',
      action: 'register_companion',
      status: 'error',
      message: 'Reservation not found',
      input,
    });
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Reservation not found' };
  }
  if (!proofCovers(payload, reservation)) {
    await ctx.logRun({ controller: 'GuestRegister', action: 'register_companion', status: 'error', message: 'Proof does not cover this booking', input });
    return FORBIDDEN;
  }

  const profile = pickProfile(params);
  const roomCode = reservation.roomCode || reservation.room || '';
  const dates = reservationDates(reservation);
  const arrivalDate = profile.arrivalDate || dates.checkin || '';
  // random token id (never <room>_<date>): companion records must not be guessable from the room and date
  const docId = generateGuestToken();
  const main = await ctx.findPrimaryGuestForReservation(reservation.id, reservation.reservationNumber);

  const doc = {
    aptId: roomCode,
    ...profile,
    arrivalDate,
    checkoutDate: profile.checkoutDate || dates.checkout,
    matchedReservationId: reservation.id,
    manualUnlock: false,
    companionGuest: true,
    isPrimaryGuest: false,
    guestLink: null,
    linkedReservationNumber: String(params.reservationNumber || reservation.reservationNumber || '').trim() || null,
    primaryGuestId: main ? main.id : null,
    registeredBy: params.actor || 'guest',
    passportUrl: profile.passportUrl || '',
  };

  const existed = await ctx.getGuest(docId);
  await ctx.saveGuest(docId, doc, { isCreate: !existed });

  await ctx.logRun({
    controller: 'GuestRegister',
    action: 'register_companion',
    status: 'ok',
    message: `Companion registered ${docId}`,
    input,
    output: { guestToken: docId, aptId: roomCode },
  });

  return {
    ok: true,
    errorCode: existed ? 'UPDATED' : 'CREATED',
    message: 'Companion registered',
    data: { guestToken: docId, aptId: roomCode, matchedReservationId: reservation.id },
  };
}

/** One of the guest's own bookings is running or still to come. */
async function hasCurrentStay(ctx, guest) {
  const today = ctx.today ? ctx.today() : tbilisiToday();
  const running = r => !!r && isActiveReservation(r) && (r.checkout || r.checkOut || '') >= today;
  for (const ref of [guest.matchedReservationId, ...(guest.relatedReservationIds || [])].filter(Boolean)) {
    if (running(await ctx.getReservation(ref))) return true;
    const base = M.reservationBaseNum(ref);
    if ((await ctx.listReservationsByNumberPrefix(base)).some(r => M.reservationBaseNum(r.reservationNumber || r.id) === base && running(r))) return true;
  }
  return false;
}

async function updateProfile(ctx, params, input) {
  const guestToken = params.guestToken;
  if (!isLikelyGuestToken(guestToken)) {
    return { ok: false, errorCode: 'BAD_REQUEST', message: 'guestToken is required' };
  }
  const existing = await ctx.getGuest(guestToken);
  if (!existing) {
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Guest not found' };
  }
  if (!(await hasCurrentStay(ctx, existing))) {
    return { ok: false, errorCode: 'STAY_OVER', message: 'This stay has ended.' };
  }

  const profile = pickProfile(params);
  const patch = {};
  for (const [k, v] of Object.entries(profile)) {
    if (v !== '' && v != null) patch[k] = v;
  }
  delete patch.passportScanResult;
  delete patch.arrivalDate;    // dates belong to the booking
  delete patch.checkoutDate;

  await ctx.saveGuest(guestToken, patch, { isCreate: false, mergeOnly: true });

  await ctx.logRun({
    controller: 'GuestRegister',
    action: 'update_profile',
    status: 'ok',
    message: `Profile patch ${guestToken}`,
    input: { ...input, guestToken },
  });

  return { ok: true, errorCode: 'UPDATED', message: 'Profile updated', data: { guestToken } };
}

function buildLiveCtx(secrets = {}) {
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const { writeSystemLog } = require('../lib/logging');
  const guestUnlockCtx = require('./guestUnlock').buildLiveCtx();

  const db = getFirestore();

  const shared = require('./guestApi').buildLiveCtx(secrets);

  return {
    guard: shared.guard,
    listReservationsByNumberPrefix: shared.listReservationsByNumberPrefix,
    verifyProof: (token) => proofLib.verify(secrets.proofSecret, token),
    getReservation: async (id) => {
      const snap = await db.collection('reservations').doc(id).get();
      return snap.exists ? { id, ...snap.data() } : null;
    },
    findReservationByNumber: async (num) => {
      const snap = await db
        .collection('reservations')
        .where('reservationNumber', '==', String(num))
        .limit(5)
        .get();
      for (const doc of snap.docs) {
        const data = doc.data();
        if (isActiveReservation(data)) return { id: doc.id, ...data };
      }
      return null;
    },
    findPrimaryGuestForReservation: async (resId, resNum) => {
      const ids = [resId, resNum].filter(Boolean);
      for (const id of ids) {
        const snap = await db
          .collection('checkin_guests')
          .where('matchedReservationId', '==', id)
          .limit(10)
          .get();
        for (const doc of snap.docs) {
          const data = doc.data();
          if (data.companionGuest) continue;
          // a returning primary guest is found by isPrimaryGuest / the linked booking, not by having a passport (Airbnb has none)
          if ((data.isPrimaryGuest === true || data.passportUrl) && isLikelyGuestToken(doc.id)) return { id: doc.id, ...data };
        }
      }
      return null;
    },
    getGuest: async (guestToken) => {
      const snap = await db.collection('checkin_guests').doc(guestToken).get();
      return snap.exists ? snap.data() : null;
    },
    saveGuest: async (guestToken, data, opts = {}) => {
      const ref = db.collection('checkin_guests').doc(guestToken);
      if (opts.mergeOnly) {
        await ref.set({ ...data, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return;
      }
      if (opts.isCreate) {
        await ref.set({ ...data, submittedAt: FieldValue.serverTimestamp() });
      } else {
        await ref.set({ ...data, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
    },
    runGuestUnlock: (p) => runGuestUnlock({ ...guestUnlockCtx, logRun: (e) => writeSystemLog(db, e) }, p),
    logRun: (entry) => writeSystemLog(db, entry),
  };
}

function registerCloudFunction() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');

  const { defineSecret } = require('firebase-functions/params');
  const PROOF_SECRET = defineSecret('GUEST_PROOF_SECRET');

  return onCall({ region: 'europe-west1', secrets: [PROOF_SECRET] }, async (request) => {
    const data = request.data || {};
    const ctx = buildLiveCtx({ proofSecret: PROOF_SECRET.value() });
    try {
      return await runGuestRegister(ctx, data, { ip: require('./guestApi').clientIp(request) });
    } catch (err) {
      await ctx.logRun({
        controller: 'GuestRegister',
        action: data.mode || 'register_primary',
        status: 'error',
        message: err.message || String(err),
        input: { mode: data.mode, reservationId: data.reservationId },
      });
      throw new HttpsError('internal', err.message || 'GuestRegister failed');
    }
  });
}

module.exports = { runGuestRegister, buildLiveCtx, registerCloudFunction, pickProfile };
