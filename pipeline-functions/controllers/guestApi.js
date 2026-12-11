'use strict';
/**
 * GuestApi: what the guest page used to read straight from Firestore, now answered by the server.
 *
 *   guestFind   find the booking (name + arrival date, or booking number), its sibling rooms,
 *               an existing guest record, companion join links. Never returns phone, email or door codes.
 *   guestStay   the guest's own apartment, own reservations and elevator code.
 *               Door code, Wi-Fi, door photo, smart-lock password and elevator code are only included
 *               when this guest's own booking is checked in (same rule as shared/guest-unlock.js).
 *
 * All data access goes through `ctx`, so the logic is tested with a fake database.
 */

const M = require('../lib/guest-match');
const S = require('../lib/stay-chain');
const { computeGuestUnlock, parseCheckInHour, tbilisiToday, normalizeStayDate } = require('../lib/guest-unlock');
const { isLikelyGuestToken } = require('../lib/guest-token');
const { redactGuest } = require('../lib/guest-redact');
const { findByName } = require('../lib/name-match');
const G = require('../lib/search-guard');

const PUBLIC_RES_FIELDS = ['reservationNumber', 'roomCode', 'checkin', 'checkIn', 'checkout', 'checkOut', 'status', 'guest', 'guestName', 'source'];
const APT_ALWAYS_REMOVE = ['tuyaDeviceId', 'updatedAt'];
const APT_LOCKED_REMOVE = ['doorCode', 'lockboxCode', 'entranceCode', 'wifiName', 'wifiPass', 'doorPhotoUrl', 'videoUrl'];

// ---------------------------------------------------------------- helpers

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isCancelled = r => String(r.status || '').toUpperCase() === 'CANCELLED';
const resBase = r => M.reservationBaseNum(r.reservationNumber || r.id);
const byRoom = (a, b) => String(a.roomCode || '').localeCompare(String(b.roomCode || ''));

/** Firestore Timestamps become {seconds, nanoseconds}; nothing else is changed. */
function plain(v) {
  if (v == null || typeof v !== 'object') return v;
  if (typeof v.toDate === 'function') {
    const d = v.toDate();
    return { seconds: Math.floor(d.getTime() / 1000), nanoseconds: 0 };
  }
  if (Array.isArray(v)) return v.map(plain);
  const out = {};
  for (const k of Object.keys(v)) out[k] = plain(v[k]);
  return out;
}

function pubRes(r) {
  const out = { id: r.id };
  for (const k of PUBLIC_RES_FIELDS) if (r[k] !== undefined) out[k] = r[k];
  // a back-to-back stay (stayViews): the dates only, never the lock passwords of its bookings
  const brief = b => ({ id: b.id, checkin: b.checkin, checkout: b.checkout });
  if (r.stayBookings) {
    out.ownCheckin = r.ownCheckin;
    out.ownCheckout = r.ownCheckout;
    out.stayBookings = r.stayBookings.map(brief);
    out.stayPending = r.stayPending ? brief(r.stayPending) : null;
  }
  return out;
}

/** The guest's own bookings with their whole back-to-back stay (the same rule as the page's direct path). */
async function withStays(ctx, list, preferId) {
  const pool = [];
  const decisions = {};
  for (const room of [...new Set(list.map(r => r.roomCode).filter(Boolean))]) {
    try {
      pool.push(...await ctx.listReservationsByRoom(room));
      for (const l of await ctx.listStayLinks(room)) decisions[l.id] = l.status;
    } catch (e) { /* without them the bookings are shown as they are */ }
  }
  return S.stayViews(list, pool, decisions, preferId);
}

function maskDigits(s) {
  return String(s || '').replace(/\d[\d \-]{1,}\d#?/g, '••••');
}

function filterApt(apt, unlocked) {
  if (!apt) return null;
  const out = { ...plain(apt) };
  for (const k of APT_ALWAYS_REMOVE) delete out[k];
  if (!unlocked) {
    for (const k of APT_LOCKED_REMOVE) delete out[k];
    if (out.instructions) out.instructions = maskDigits(out.instructions);
    if (Array.isArray(out.photoCaptions)) out.photoCaptions = out.photoCaptions.map(maskDigits);
    // the unit's lock box code is gone above; arrival steps of a type are config (placeholders only, no codes)
  }
  return out;
}

const bad = (errorCode, message) => ({ ok: false, errorCode, message });

async function limited(ctx, key, max, windowSec) {
  try {
    return !!(await ctx.rateLimit(key, max, windowSec));   // true = over the limit
  } catch (e) {
    return false;   // a broken limiter must not lock guests out
  }
}

/** For searching and signing up: if the limit cannot be checked, the answer is no. */
async function limitedStrict(ctx, key, max, windowSec) {
  try {
    return !!(await ctx.rateLimit(key, max, windowSec));
  } catch (e) {
    console.error('[guestFind] request limit unavailable:', e && e.message);
    return true;
  }
}

// -------------------------------------------------------- shared lookups

/** Same as the page's loadSiblingReservations: the booking's rooms (same base number), not cancelled. */
async function loadSiblings(ctx, resIdOrNum) {
  if (!resIdOrNum) return [];
  const base = M.reservationBaseNum(resIdOrNum);
  if (!base) return [];
  const [own, sibs] = await Promise.all([
    ctx.getReservation(resIdOrNum).catch(() => null),
    ctx.listReservationsByNumberPrefix(base).catch(() => []),
  ]);
  let finalBase = base;
  let docs = sibs || [];
  if (own) finalBase = M.reservationBaseNum(own.reservationNumber || own.id) || base;
  if (finalBase !== base) docs = (await ctx.listReservationsByNumberPrefix(finalBase).catch(() => [])) || [];
  return docs.filter(r => !isCancelled(r)).filter(r => resBase(r) === finalBase).sort(byRoom);
}

/** Same as the page's findExistingPrimaryGuest. */
async function findExistingPrimaryGuest(ctx, resId, resNum) {
  for (const id of [resId, resNum].filter(Boolean)) {
    const guests = await ctx.listGuestsByMatchedReservation(id, 10).catch(() => []);
    for (const g of guests) {
      if (g.companionGuest) continue;
      if ((g.isPrimaryGuest === true || g.passportUrl) && isLikelyGuestToken(g.id)) return g;
    }
  }
  return null;
}

// --------------------------------------------------------------- guestFind

/** Anything shaped like a channel confirmation number: long, and with digits in it. */
const looksLikeNumber = name => M._looksLikeBookingRef(name) && (M._normRef(name).match(/\d/g) || []).length >= 3;

/** The booking with exactly this channel confirmation number, arriving on the typed date. */
async function findByNumber(ctx, name, arrival) {
  if (!M._looksLikeBookingRef(name)) return null;
  const typed = name.trim();
  const rows = await ctx.listReservationsByBookingIds([...new Set([typed, typed.toUpperCase(), M._normRef(name)])]).catch(() => []);
  return rows.find(r => !isCancelled(r) && M._normRef(r.bookingId) === M._normRef(name) && (r.checkin || r.checkIn || '') === arrival) || null;
}

async function recordFailure(ctx, params, name, arrival, near, locked) {
  const one = near.length === 1 ? near[0] : null;
  try {
    await ctx.addSearchFailure({
      input_name: name, input_date: arrival, input_booking_ref: '',
      input_apt: str(params.aptHint, 20), input_contact: str(params.contact, 80),
      input_contact_type: str(params.contactType, 10) || 'wa', search_mode: 'name',
      best_match_name: one ? (one.guest || one.guestName || '') : '',
      best_match_score: one ? 1 : 0, best_match_room: one ? (one.roomCode || '') : '',
      resolved: false, ...(locked ? { locked } : {}),
    });
  } catch (e) { /* logging only */ }
}

/**
 * Look a name up among that day's arrivals, within the wrong-try limits. A closed search answers exactly like a name
 * that was not found, so nothing can be learnt from it. If the limits cannot be checked, nothing is found.
 */
async function findName(ctx, params, name, arrival, meta) {
  const now = ctx.now ? ctx.now() : Date.now();
  const mark = G.markOf(arrival, name);
  const address = meta.ip || '?';
  const wanted = looksLikeNumber(name) ? [['address', address], ['numbers', 'all']] : [['date', arrival], ['address', address], ['all', 'all']];
  const none = { best: null, pool: [] };
  const report = async (kind, id) => {
    if (await G.note(ctx, 'report', kind + ':' + id, String(now), now)) await recordFailure(ctx, params, name, arrival, [], kind);
  };
  try {
    const ticket = await G.take(ctx, wanted, mark, now);
    if (ticket.closed) {
      await report(ticket.closed, ticket.closed === 'date' ? arrival : ticket.closed === 'address' ? address : 'all');
      return none;
    }
    // a number that matched no booking is never read as a name, or the limits for names could be skipped
    const pool = looksLikeNumber(name) ? [] : (await ctx.listReservationsByCheckin(arrival)).filter(r => !isCancelled(r));
    const { best, near } = findByName(name, pool);
    if (best) {
      if (await G.isClosed(ctx, 'booking', resBase(best), now)) return none;
      await G.giveBack(ctx, ticket.taken, mark);
      return { best, pool };
    }
    for (const r of near) await G.note(ctx, 'booking', resBase(r), mark, now);
    await recordFailure(ctx, params, name, arrival, near);
    return none;
  } catch (e) {
    console.error('[guestFind] wrong-try limits unavailable:', e && e.message);
    return none;
  }
}

async function runGuestFind(ctx, params, meta = {}) {
  const mode = str(params.mode, 20) || 'find';
  if (mode === 'existing') return runExisting(ctx, params, meta);
  if (mode === 'siblings') return runSiblings(ctx, params, meta);
  if (mode === 'companion') return runCompanion(ctx, params, meta);
  if (mode === 'related') return runRelated(ctx, params, meta);
  if (mode !== 'find') return bad('BAD_REQUEST', 'unknown mode');

  const name = str(params.name, 200);
  const arrival = /^\d{4}-\d{2}-\d{2}$/.test(str(params.arrival, 10)) ? str(params.arrival, 10) : '';
  if (!name || !arrival) return bad('BAD_REQUEST', 'name and arrival date are required');
  if (await limitedStrict(ctx, 'find:' + (meta.ip || '?'), 20, 600)) return bad('RATE_LIMITED', 'Too many searches. Please wait a few minutes.');

  let best = await findByNumber(ctx, name, arrival);
  let pool = [];
  const byName = !best;   // only a name that truly matched may open a record that already exists
  const bestScore = best ? 10 : 3;
  if (best) pool = (await ctx.listReservationsByCheckin(arrival)).filter(r => !isCancelled(r));
  else ({ best, pool } = await findName(ctx, params, name, arrival, meta));
  if (!best) return { ok: true, found: false };
  try { if (ctx.noteFound) await ctx.noteFound(resBase(best), meta.ip || '?'); } catch (e) { /* only the watch uses it */ }

  let group = [best];
  const baseRn = M.reservationBaseNum(String(best.reservationNumber || best.id || '').trim());
  if (baseRn) {
    try {
      const sibs = (await ctx.listReservationsByNumberPrefix(baseRn)).filter(r => !isCancelled(r)).filter(r => resBase(r) === baseRn);
      if (sibs.length) group = sibs;
    } catch (e) { /* single match */ }
  }

  const relatedIds = [];
  try {
    for (const rb of M._relatedBookings(best, pool)) {
      if (group.some(g => resBase(g) === resBase(rb))) continue;
      const more = await loadSiblings(ctx, rb.id);
      (more.length ? more : [rb]).forEach(a => { if (!group.some(g => g.id === a.id)) group.push(a); });
      relatedIds.push(rb.id);
    }
    group.sort(byRoom);
  } catch (e) { /* keep what we have */ }

  const existing = await findExistingPrimaryGuest(ctx, best.id, best.reservationNumber);
  const proof = ctx.signProof({ bases: [...new Set(group.map(resBase).filter(Boolean))], byName });
  return {
    ok: true, found: true, score: bestScore,
    best: pubRes(best), group: group.map(pubRes), relatedIds,
    existing: byName && existing ? redactGuest(plain(existing)) : null, proof,
    ...(!byName && existing ? { registered: true } : {}),
  };
}

async function runExisting(ctx, params, meta) {
  if (await limitedStrict(ctx, 'existing:' + (meta.ip || '?'), 60, 600)) return bad('RATE_LIMITED', 'Too many requests.');
  const payload = ctx.verifyProof(str(params.proof, 2000));
  const base = M.reservationBaseNum(str(params.reservationNumber, 60) || str(params.reservationId, 60));
  if (!payload || !base || !(payload.bases || []).includes(base)) return bad('FORBIDDEN', 'Booking not verified');
  if (!payload.byName) return { ok: true, existing: null };
  const existing = await findExistingPrimaryGuest(ctx, str(params.reservationId, 60), str(params.reservationNumber, 60));
  return { ok: true, existing: existing ? redactGuest(plain(existing)) : null };
}

/** A guest may only ask about their own bookings (matched booking plus the related ones saved on their record). */
async function ownBases(ctx, guestToken) {
  if (!isLikelyGuestToken(guestToken)) return null;
  const guest = await ctx.getGuest(guestToken);
  if (!guest) return null;
  const refs = [guest.matchedReservationId, guest.linkedReservationNumber, ...(guest.relatedReservationIds || [])].filter(Boolean);
  return { guest, bases: new Set(refs.map(M.reservationBaseNum).filter(Boolean)) };
}

/** Phone digits of the guest's own contact, used only when the booking has no phone (never to loosen the search rule). */
function contactDigits(contact) {
  const d = String(contact || '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-7) : '';
}

/**
 * Bookings made AFTER registration by the same person: the SAME rule as at search time (M._relatedBookings:
 * same name with the room tag stripped, same check-in date, same phone when both have one, not cancelled),
 * only stricter: when the booking has no phone, the guest's own contact number (if it is a number) must match too.
 * Returns the new bookings' siblings plus the ids to keep on the guest record.
 */
async function findLaterRelated(ctx, guest, knownBases) {
  const ref = guest.matchedReservationId;
  if (!ref) return { reservations: [], relatedIds: [] };
  const mine = (await loadSiblings(ctx, ref)).filter(r => !isCancelled(r));
  const best = mine[0];
  const ci = best && (best.checkin || best.checkIn);
  if (!best || !ci) return { reservations: [], relatedIds: [] };
  const pool = (await ctx.listReservationsByCheckin(ci)).filter(r => !isCancelled(r));
  const ph = M.normalizePhone(best.phone || '') || contactDigits(guest.contact);
  const found = M._relatedBookings(best, pool).filter(r => {
    if (knownBases.has(resBase(r))) return false;
    const rp = M.normalizePhone(r.phone || '');
    return !ph || !rp || rp === ph;
  });
  const reservations = [];
  const relatedIds = [];
  const seen = new Set();
  for (const rb of found) {
    if (seen.has(resBase(rb))) continue;
    seen.add(resBase(rb));
    const more = await loadSiblings(ctx, rb.id);
    (more.length ? more : [rb]).forEach(a => { if (!reservations.some(g => g.id === a.id)) reservations.push(a); });
    relatedIds.push(rb.id);
  }
  return { reservations: reservations.sort(byRoom), relatedIds };
}

async function runRelated(ctx, params, meta) {
  if (await limited(ctx, 'related:' + (meta.ip || '?'), 60, 600)) return bad('RATE_LIMITED', 'Too many requests.');
  const own = await ownBases(ctx, str(params.guestToken, 80));
  if (!own) return bad('FORBIDDEN', 'Not your booking');
  if (own.guest.companionGuest) return { ok: true, reservations: [], relatedIds: [] };
  const r = await findLaterRelated(ctx, own.guest, own.bases);
  return { ok: true, reservations: r.reservations.map(pubRes), relatedIds: r.relatedIds };
}

async function runSiblings(ctx, params, meta) {
  if (await limited(ctx, 'siblings:' + (meta.ip || '?'), 120, 600)) return bad('RATE_LIMITED', 'Too many requests.');
  const own = await ownBases(ctx, str(params.guestToken, 80));
  const ref = str(params.reservationRef, 80);
  if (!own || !ref || !own.bases.has(M.reservationBaseNum(ref))) return bad('FORBIDDEN', 'Not your booking');
  const found = await loadSiblings(ctx, ref);
  let refCancelled = false;
  if (!found.length) {
    const doc = await ctx.getReservation(ref).catch(() => null);
    refCancelled = !!doc && isCancelled(doc);
  }
  const reservations = await withStays(ctx, found, own.guest.matchedReservationId);
  return { ok: true, reservations: reservations.map(pubRes), refCancelled };
}

async function runCompanion(ctx, params, meta) {
  const token = str(params.joinToken, 100);
  if (token.length < 16) return { ok: true, found: false };
  if (await limitedStrict(ctx, 'join:' + (meta.ip || '?'), 30, 600)) return bad('RATE_LIMITED', 'Too many requests.');
  const guests = await ctx.listGuestsByCompanionToken(token);
  const primary = guests.find(g => !g.companionGuest);
  if (!primary) return { ok: true, found: false };
  const base = M.reservationBaseNum(primary.matchedReservationId);
  if (!base) return { ok: true, found: false };
  const res = (await ctx.listReservationsByNumberPrefix(base)).filter(r => !isCancelled(r)).filter(r => resBase(r) === base);
  if (!res.length) return { ok: true, found: false };
  for (const rid of primary.relatedReservationIds || []) {
    for (const m of await loadSiblings(ctx, rid)) if (!res.some(x => x.id === m.id)) res.push(m);
  }
  const proof = ctx.signProof({ bases: [...new Set([base, ...res.map(resBase)].filter(Boolean))] });
  return {
    ok: true, found: true, base, proof,
    // not the main guest's record id: that is the key to their page
    primary: { matchedReservationId: primary.matchedReservationId || null, relatedReservationIds: primary.relatedReservationIds || [] },
    reservations: res.map(pubRes),
  };
}

// --------------------------------------------------------------- guestStay

function pickBest(pool) {
  const withPw = pool.filter(r => r.tuyaPassword);
  return (withPw.length ? withPw : pool).sort((a, b) => ((a.checkin || a.checkIn || '') < (b.checkin || b.checkIn || '') ? -1 : 1))[0] || null;
}

async function runGuestStay(ctx, params, meta = {}) {
  const wantedApt = str(params.aptId, 30);
  const token = str(params.guestToken, 80);
  const ip = meta.ip || '?';
  if (await limited(ctx, 'stay-ip:' + ip, 300, 600)) return bad('RATE_LIMITED', 'Too many requests.');

  if (!token) {   // no guest yet: only the public part of the apartment
    const apt = wantedApt ? await ctx.getApartment(wantedApt) : null;
    return { ok: true, unlocked: false, state: 'locked', reason: 'no_guest', aptId: wantedApt, apt: filterApt(apt, false),
      reservation: null, reservations: [], ownCancelled: false, elevator: null };
  }

  const own = await ownBases(ctx, token);
  if (!own) return bad('NOT_FOUND', 'Guest not found');
  if (await limited(ctx, 'stay:' + token, 120, 600)) return bad('RATE_LIMITED', 'Too many requests.');
  const guest = own.guest;

  const clock = ctx.testClock || {};   // only tests set this; a request can never change the clock
  const today = clock.today || tbilisiToday();
  const all = [];
  for (const base of own.bases) {
    for (const r of await ctx.listReservationsByNumberPrefix(base).catch(() => [])) {
      if (resBase(r) === base && !all.some(x => x.id === r.id)) all.push(r);
    }
  }
  const ownCancelled = all.length > 0 && all.every(isCancelled);
  const active = await withStays(ctx, all.filter(r => !isCancelled(r)).sort(byRoom), guest.matchedReservationId);
  const rooms = [...new Set(active.map(r => r.roomCode).filter(Boolean))];
  let aptId = wantedApt && (rooms.includes(wantedApt) || (!rooms.length && wantedApt === guest.aptId)) ? wantedApt : '';
  if (!aptId) aptId = (rooms.includes(guest.aptId) ? guest.aptId : '') || rooms[0] || guest.aptId || '';

  const valid = active.filter(r => r.roomCode === aptId).filter(r => (S.stayUntil(r) || r.checkOut || '') >= today);
  const current = valid.filter(r => (r.checkin || r.checkIn || '') <= today);
  const upcoming = valid.filter(r => !(r.checkin || r.checkIn) || (r.checkin || r.checkIn) > today);
  let picked = valid.find(r => r.id === guest.matchedReservationId) || null;
  if (!picked) picked = pickBest(current) || pickBest(upcoming);
  if (picked && !picked.tuyaPassword && !picked.stayBookings) {   // a sibling booking of the same room may carry the lock password
    const withPw = pickBest(valid.filter(r => r.tuyaPassword));
    if (withPw && (withPw.checkin || withPw.checkIn) === (picked.checkin || picked.checkIn)) picked = withPw;
  }

  const apt = aptId ? await ctx.getApartment(aptId) : null;
  const yesterday = new Date(new Date(today + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
  const [hkToday, hkYesterday] = aptId
    ? await Promise.all([ctx.getHkStatus(aptId, today), ctx.getHkStatus(aptId, yesterday)])
    : [null, null];
  // an extension still waiting for the host: after the confirmed stay's check-out time nothing is open
  const minutes = clock.hour != null ? clock.hour * 60 + (clock.minute || 0) : tbilisiMinutes();
  const checkOutMinutes = S.stayMinutes(apt && apt.checkOutTime);
  const waiting = !!(picked && guest.guestConfirmedCheckout !== true && S.stayPendingDue(picked, today, minutes, checkOutMinutes));
  // The guest has bookings but none is running or coming in this room: the stay is over, whatever the record says.
  const stayOver = all.length > 0 && !ownCancelled && !picked;
  const unlock = stayOver ? { unlocked: false, state: 'locked', reason: 'stay_ended' }
    : waiting ? { unlocked: false, state: 'locked', reason: 'extension_pending' } : computeGuestUnlock({
    guest,
    arrivalDate: normalizeStayDate((picked && (picked.checkin || picked.checkIn)) || guest.arrivalDate || ''),
    checkInHour: parseCheckInHour(apt && apt.checkInTime),
    hkDone: (hkToday && hkToday.done === true) || (hkYesterday && hkYesterday.done === true),
    cancelled: ownCancelled,
    checkoutDate: (picked && (picked.checkout || picked.checkOut)) || guest.checkoutDate || '',
    today,
    hour: clock.hour,
  });

  const reservation = picked ? pubRes(picked) : null;
  const running = picked && picked.stayBookings ? S.stayCurrentBooking(picked, today, minutes, checkOutMinutes) : picked;
  if (reservation && unlock.unlocked && running && running.tuyaPassword) reservation.tuyaPassword = String(running.tuyaPassword);

  let elevator = null;
  if (unlock.unlocked) {
    try {
      const { fs, rtdb } = await ctx.readElevator();
      const merged = M._buildElevatorMerged(rtdb || null, fs ? plain(fs) : null);
      if (merged) elevator = plain(merged);
    } catch (e) { /* the page keeps showing the last code */ }
  }

  return {
    ok: true, unlocked: unlock.unlocked, state: unlock.state, reason: unlock.reason, aptId,
    apt: filterApt(apt, unlock.unlocked), reservation,
    reservations: active.map(pubRes), ownCancelled, elevator,
  };
}

const tbilisiMinutes = () => { const d = new Date(Date.now() + 4 * 3600 * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// ------------------------------------------------------------- live wiring

function buildLiveCtx(secrets = {}) {
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const crypto = require('crypto');
  const proof = require('../lib/guest-proof');
  const db = getFirestore();
  const rows = snap => snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const salt = () => secrets.proofSecret || 'unset';

  return {
    // plain document access for the guest and staff gateways (they decide what is allowed)
    getDocData: async (c, id) => { const s = await db.collection(c).doc(id).get(); return s.exists ? s.data() : null; },
    queryDocs: async (c, field, value, max) => rows(await db.collection(c).where(field, '==', value).limit(max).get()),
    writeDoc: async (c, id, data, merge) => { await db.collection(c).doc(id).set(data, { merge: !!merge }); },
    addDocData: async (c, data) => (await db.collection(c).add(data)).id,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    getReservation: async id => { const s = await db.collection('reservations').doc(String(id)).get(); return s.exists ? { id: s.id, ...s.data() } : null; },
    listReservationsByCheckin: async date => rows(await db.collection('reservations').where('checkin', '==', date).get()),
    listReservationsByBookingIds: async ids => rows(await db.collection('reservations').where('bookingId', 'in', ids.slice(0, 30)).get()),
    listReservationsByNumberPrefix: async base =>
      rows(await db.collection('reservations').where('reservationNumber', '>=', base).where('reservationNumber', '<=', base + '').get()),
    listGuestsByMatchedReservation: async (id, n) => rows(await db.collection('checkin_guests').where('matchedReservationId', '==', id).limit(n).get()),
    listGuestsByCompanionToken: async t => rows(await db.collection('checkin_guests').where('companionToken', '==', t).limit(1).get()),
    getGuest: async id => { const s = await db.collection('checkin_guests').doc(id).get(); return s.exists ? { id: s.id, ...s.data() } : null; },
    getApartment: async id => { const s = await db.collection('checkin_apartments').doc(id).get(); return s.exists ? s.data() : null; },
    getHkStatus: async (room, date) => { const s = await db.collection('hk_status').doc(room + '_' + date).get(); return s.exists ? s.data() : null; },
    listReservationsByRoom: async room => rows(await db.collection('reservations').where('roomCode', '==', room).get()),
    listStayLinks: async unit => rows(await db.collection('stay_links').where('unit', '==', unit).get()),
    readElevator: async () => {
      const fsSnap = await db.collection('globals').doc('elevator_code').get();
      let rtdb = null;
      try {
        const { getDatabaseWithUrl } = require('firebase-admin/database');
        const snap = await getDatabaseWithUrl('https://sleepy-5c962-default-rtdb.europe-west1.firebasedatabase.app').ref('elevator_code').get();
        rtdb = snap.exists() ? snap.val() : null;
      } catch (e) { /* firestore copy only */ }
      return { fs: fsSnap.exists ? fsSnap.data() : null, rtdb };
    },
    addSearchFailure: async doc => { await db.collection('search_failures').add({ ...doc, timestamp: FieldValue.serverTimestamp() }); },
    guard: (keys, change) => {
      const refs = keys.map(k => db.collection('guest_rate_limits').doc('g_' + crypto.createHash('sha256').update(salt() + '|' + k).digest('hex').slice(0, 40)));
      return db.runTransaction(async tx => {
        const lists = (await tx.getAll(...refs)).map(s => (s.exists ? s.data().hits || [] : []));
        const out = change(lists);
        out.lists.forEach((hits, i) => tx.set(refs[i], { hits, expiresAt: new Date(Date.now() + 26 * 3600 * 1000) }));
        return out.value;
      });
    },
    rateLimit: async (key, max, windowSec) => {
      const win = Math.floor(Date.now() / 1000 / windowSec);
      const id = crypto.createHash('sha256').update(salt() + '|' + key).digest('hex').slice(0, 40) + '_' + win;
      const ref = db.collection('guest_rate_limits').doc(id);
      return db.runTransaction(async tx => {
        const s = await tx.get(ref);
        const n = (s.exists ? s.data().n : 0) + 1;
        tx.set(ref, { n, expiresAt: new Date((win + 2) * windowSec * 1000) });
        return n > max;   // true = over the limit
      });
    },
    noteFound: async (booking, address) => {
      const short = v => crypto.createHash('sha256').update(salt() + '|' + v).digest('hex').slice(0, 16);
      await db.collection('search_found').add({ at: Date.now(), booking: short(booking), address: short(address) });
    },
    signProof: payload => proof.sign(secrets.proofSecret, payload),
    verifyProof: token => proof.verify(secrets.proofSecret, token),
  };
}

function clientIp(request) {
  const h = (request.rawRequest && request.rawRequest.headers) || {};
  // The visitor can send any x-forwarded-for they like; Google adds the real address at the END of it.
  const f = String(h['x-forwarded-for'] || '').split(',').pop().trim();
  return f || (request.rawRequest && request.rawRequest.ip) || '?';
}

function registerCloudFunctions() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');
  const { defineSecret } = require('firebase-functions/params');
  const PROOF_SECRET = defineSecret('GUEST_PROOF_SECRET');
  const base = { region: 'europe-west1', timeoutSeconds: 30, maxInstances: 10 };

  const wrap = (run, secretsFn) => async request => {
    try {
      const ctx = buildLiveCtx(secretsFn());
      return await run(ctx, request.data || {}, { ip: clientIp(request) });
    } catch (err) {
      console.error('[guestApi]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  };

  return {
    guestFind: onCall({ ...base, secrets: [PROOF_SECRET] }, wrap(runGuestFind, () => ({ proofSecret: PROOF_SECRET.value() }))),
    guestStay: onCall({ ...base }, wrap(runGuestStay, () => ({}))),
  };
}

module.exports = {
  runGuestFind, runGuestStay, registerCloudFunctions, buildLiveCtx,
  filterApt, pubRes, plain, maskDigits, findLaterRelated, ownBases, loadSiblings, clientIp, limited, limitedStrict, withStays,
};
