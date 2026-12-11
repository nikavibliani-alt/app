'use strict';
/**
 * guestData: the guest page's only way to the database. The page speaks the same get / query / set / add it used
 * with Firestore (shared/server-db.js); what is allowed is decided here, per guest, and everything else is refused.
 *
 * Who the guest is: the token of their own record (the random id in their personal link).
 *   without a token   public settings (some keys of checkin_admin/config) and room names
 *   with a token      their own record (phone masked, no passport link), how their own booking's other records
 *                     are linked, their own requests, "is my room cleaned", and the entrance code once let in
 * Guests can never write the fields that decide access (manual unlock, booking, room, dates) except to values
 * their own bookings already have.
 */

const crypto = require('crypto');
const M = require('../lib/guest-match');
const { tbilisiToday } = require('../lib/guest-unlock');
const S = require('../lib/stay-chain');
const { roomGroup } = require('../lib/room-group');
const { redactGuest } = require('../lib/guest-redact');
const { PASSPORT_PATH } = require('../lib/passport-path');
const api = require('./guestApi');

const PUBLIC_CONFIG = ['aptTypes', 'houseRules', 'laundryItems', 'locationInfo', 'parkingInfo', 'roomCategories',
  'services', 'shuttleInfo', 'visibility', 'sectionLabels', 'waitingTabs'];
const REQUEST_COLS = ['checkin_requests', 'service_requests'];
const OWN_FIELDS = ['guestConfirmedCheckin', 'guestConfirmedCheckinAt', 'guestConfirmedCheckout', 'guestConfirmedCheckoutAt',
  'expectedCheckInWindow', 'expectedCheckInTime', 'passportUpdatedAt', 'passportSkipped', 'skipReason',
  'agreementSigned', 'agreementSignedAt', 'agreementVersion', 'agreementSignature', 'rulesAcknowledged',
  'agreementText', 'agreementRules', 'agreementPageLang'];
const LINK_FIELDS = ['matchedReservationId', 'relatedReservationIds', 'primaryGuestId', 'aptId', 'companionGuest'];
const ID = /^[A-Za-z0-9_-]{1,150}$/;

const no = (errorCode = 'FORBIDDEN', message = 'Not allowed') => ({ ok: false, errorCode, message });
const isCancelled = r => String(r.status || '').toUpperCase() === 'CANCELLED';
const baseOf = ref => (ref ? M.reservationBaseNum(String(ref)) : '');
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const found = (id, data) => ({ ok: true, doc: data ? { id, data: api.plain(data) } : null });

/** {__serverTimestamp:true} from the page becomes the server's own time. */
function stamp(ctx, v, depth = 0) {
  if (v == null || typeof v !== 'object') return v;
  if (v.__serverTimestamp === true) return ctx.serverTimestamp();
  if (depth > 5) return null;
  if (Array.isArray(v)) return v.map(x => stamp(ctx, x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stamp(ctx, x, depth + 1)]));
}

/** The guest, their bookings, and the rooms and dates those bookings have. */
async function scope(ctx, token) {
  const own = await api.ownBases(ctx, token);
  if (!own) return null;
  const reservations = [];
  for (const base of own.bases) {
    for (const r of await ctx.listReservationsByNumberPrefix(base).catch(() => [])) {
      if (baseOf(r.reservationNumber || r.id) === base && !reservations.some(x => x.id === r.id)) reservations.push(r);
    }
  }
  const live = reservations.filter(r => !isCancelled(r));
  return {
    token, guest: own.guest, bases: own.bases, reservations: live,
    rooms: new Set(live.map(r => r.roomCode).filter(Boolean)),
    dates: new Set(live.flatMap(r => [r.checkin, r.checkIn, r.checkout, r.checkOut]).filter(Boolean)),
  };
}

/** Booking ids the guest may add to their own record: the same rule the booking search itself uses. */
async function allowedRelated(ctx, s) {
  const ok = new Set();
  const primary = s.guest.primaryGuestId ? await ctx.getGuest(s.guest.primaryGuestId) : null;
  if (primary) for (const id of [primary.matchedReservationId, ...(primary.relatedReservationIds || [])]) if (id) ok.add(id);
  const mine = await api.loadSiblings(ctx, s.guest.matchedReservationId);
  const best = mine[0];
  const checkin = best && (best.checkin || best.checkIn);
  if (checkin) {
    const pool = (await ctx.listReservationsByCheckin(checkin)).filter(r => !isCancelled(r));
    for (const r of M._relatedBookings(best, pool)) ok.add(r.id);
  }
  return ok;
}

// ---------------------------------------------------------------- reading

async function read(ctx, p, s, meta, token) {
  const { col, id } = p;
  if (col === 'checkin_admin') {
    if (id !== 'config') return no();
    return found(id, pick((await ctx.getDocData(col, id)) || {}, PUBLIC_CONFIG));
  }
  if (col === 'checkin_rooms') return found(id, await ctx.getDocData(col, id));
  if (!s) return col === 'checkin_guests' && id === token ? found(id, null) : no();
  if (col === 'checkin_guests') {
    if (id === s.token) return found(id, redactGuest(await ctx.getDocData(col, id)));
    const other = await ctx.getDocData(col, id);
    const mine = other && (other.primaryGuestId === s.token || id === s.guest.primaryGuestId || s.bases.has(baseOf(other.matchedReservationId)));
    return found(id, mine ? pick(other, LINK_FIELDS) : null);
  }
  if (col === 'hk_status') {
    const room = id.slice(0, id.lastIndexOf('_'));
    const d = s.rooms.has(room) ? await ctx.getDocData(col, id) : null;
    return found(id, d ? { done: d.done === true } : null);
  }
  if (col === 'checkin_type_codes') {
    for (const room of s.rooms) {
      const site = ((await ctx.getDocData('checkin_rooms', room)) || {}).site;
      if (roomGroup(room, site) !== id) continue;
      const stay = await api.runGuestStay(ctx, { guestToken: s.token, aptId: room }, meta);
      if (stay.unlocked && stay.aptId === room) return found(id, pick((await ctx.getDocData(col, id)) || {}, ['entranceCode']));
    }
    return found(id, null);
  }
  return no();
}

async function list(ctx, p, s) {
  const where = Array.isArray(p.where) ? p.where : [];
  if (!s || where.length !== 1) return no();
  const [field, op, value] = where[0];
  if (op !== '==' || typeof value !== 'string' || !value) return no();
  const max = Math.min(Math.max(Number(p.limit) || 50, 1), 50);
  if (p.col === 'checkin_requests' && field === 'guestId' && value === s.token) {
    const rows = await ctx.queryDocs(p.col, field, value, max);
    return { ok: true, docs: rows.map(({ id, ...data }) => ({ id, data: api.plain(data) })) };
  }
  if (p.col === 'checkin_guests' && field === 'matchedReservationId' && s.bases.has(baseOf(value))) {
    const rows = await ctx.queryDocs(p.col, field, value, max);
    return { ok: true, docs: rows.map(({ id, ...data }) => ({ id, data: api.plain(id === s.token ? redactGuest(data) : pick(data, LINK_FIELDS)) })) };
  }
  return no();
}

// ---------------------------------------------------------------- writing

/** What a guest may change on their own record. Anything else in the call is ignored. */
async function ownPatch(ctx, s, data) {
  const patch = pick(data, OWN_FIELDS);
  if (typeof data.passportUrl === 'string' && PASSPORT_PATH.test(data.passportUrl)) {
    patch.passportUrl = data.passportUrl;
    if (data.passportScanResult && Object.keys(data.passportScanResult).length === 0) patch.passportScanResult = {};
  }
  if (/^[A-Za-z0-9_-]{16,100}$/.test(data.companionToken || '') && !s.guest.companionToken && !s.guest.companionGuest) patch.companionToken = data.companionToken;
  if (typeof data.matchedReservationId === 'string' && s.reservations.some(r => r.id === data.matchedReservationId)) patch.matchedReservationId = data.matchedReservationId;
  if (s.rooms.has(data.aptId)) patch.aptId = data.aptId;
  const asked = ['arrivalDate', 'checkoutDate'].filter(k => data[k]);
  if (asked.length) {   // their own bookings' dates, or those of the whole back-to-back stay they belong to
    const dates = new Set(s.dates);
    for (const v of await api.withStays(ctx, s.reservations, s.guest.matchedReservationId)) for (const d of [v.checkin, v.checkout, v.checkOut]) if (d) dates.add(d);
    for (const k of asked) if (dates.has(data[k])) patch[k] = data[k];
  }
  if (Array.isArray(data.relatedReservationIds)) {
    const have = s.guest.relatedReservationIds || [];
    const ok = await allowedRelated(ctx, s);
    const add = data.relatedReservationIds.filter(x => typeof x === 'string' && !have.includes(x) && ok.has(x));
    if (add.length) patch.relatedReservationIds = [...have, ...add].slice(0, 20);
  }
  return patch;
}

/**
 * A record for another room of the same stay (second room, or the booking was moved): built from their own one.
 * The server chooses the new record's id; the one the page sends only counts when it is already theirs.
 */
async function otherRecord(ctx, p, s, data) {
  const existing = await ctx.getDocData('checkin_guests', p.id);
  if (existing && !(existing.primaryGuestId === s.token && p.merge)) return no();
  const res = s.reservations.find(r => r.id === data.matchedReservationId);
  if (!res || !res.roomCode) return no();
  const where = {
    aptId: res.roomCode, matchedReservationId: res.id,
    arrivalDate: res.checkin || res.checkIn || s.guest.arrivalDate || '',
    checkoutDate: res.checkout || res.checkOut || s.guest.checkoutDate || '',
  };
  if (existing) {
    await ctx.writeDoc('checkin_guests', p.id, { ...where, updatedAt: ctx.serverTimestamp() }, true);
    return { ok: true };
  }
  const have = (await ctx.queryDocs('checkin_guests', 'matchedReservationId', res.id, 20)).find(g => g.primaryGuestId === s.token && g.aptId === res.roomCode);
  if (have) {
    await ctx.writeDoc('checkin_guests', have.id, { ...where, updatedAt: ctx.serverTimestamp() }, true);
    return { ok: true };
  }
  const { id, submittedAt, updatedAt, ...mine } = s.guest;
  const record = { ...mine, ...where, submittedAt: ctx.serverTimestamp() };
  if (res.id !== s.guest.matchedReservationId) record.primaryGuestId = s.token;
  if (s.rooms.has(data.movedFrom) || data.movedFrom === s.guest.aptId) record.movedFrom = data.movedFrom;
  await ctx.writeDoc('checkin_guests', crypto.randomBytes(16).toString('hex'), record, false);
  return { ok: true };
}

/** Request fields as the page sends them, minus anything the server decides. */
function requestPatch(data) {
  const { guestId, guestContact, guestContactType, guestName, status, done, serviceRequestId, aptId, roomCode, ...rest } = data;
  const patch = { ...rest };
  if (status === 'PENDING' || status === 'CANCELLED') patch.status = status;
  if (done === false) patch.done = false;
  return patch;
}

async function writeRequest(ctx, p, s, data) {
  const col = p.col;
  const room = [data.aptId, data.roomCode].find(r => s.rooms.has(r)) || s.guest.aptId || '';
  const who = { guestContact: s.guest.contact || '' };
  if (col === 'service_requests') Object.assign(who, { guestName: s.guest.name || '', guestContactType: s.guest.contactType || '' });
  const patch = requestPatch(data);
  if (col === 'checkin_requests' && typeof data.serviceRequestId === 'string' && ID.test(data.serviceRequestId)) {
    const sr = await ctx.getDocData('service_requests', data.serviceRequestId);
    if (sr && sr.guestId === s.token) patch.serviceRequestId = data.serviceRequestId;
  }
  if (p.op === 'add') {
    if (data.guestId !== s.token) return no();
    const record = { ...patch, ...who, guestId: s.token, status: 'PENDING', aptId: room };
    if (col === 'checkin_requests') record.done = false; else record.roomCode = room;
    return { ok: true, id: await ctx.addDocData(col, stamp(ctx, record)) };
  }
  const existing = await ctx.getDocData(col, p.id);
  if (!existing || existing.guestId !== s.token || !p.merge) return no();
  await ctx.writeDoc(col, p.id, stamp(ctx, patch), true);
  return { ok: true };
}

async function write(ctx, p, s) {
  const data = p.data && typeof p.data === 'object' && !Array.isArray(p.data) ? p.data : null;
  if (!s || !data) return no();
  if (JSON.stringify(data).length > (p.col === 'checkin_guests' ? 20000 : 8000)) return no('TOO_LARGE', 'Too much text.');
  if (REQUEST_COLS.includes(p.col)) return writeRequest(ctx, p, s, data);
  if (p.col !== 'checkin_guests' || p.op !== 'set') return no();
  const today = (ctx.testClock && ctx.testClock.today) || tbilisiToday();
  // over only when no booking of theirs, nor the back-to-back booking that continues it, reaches today
  const stays = await api.withStays(ctx, s.reservations, s.guest.matchedReservationId);
  if (s.reservations.length && !stays.some(r => String(S.stayUntil(r) || r.checkout || r.checkOut || '') >= today)) return no('STAY_OVER', 'This stay has ended.');
  if (p.id !== s.token) {
    const r = await otherRecord(ctx, p, s, data);
    return r;
  }
  if (!p.merge) return no();
  const patch = await ownPatch(ctx, s, data);
  if (Object.keys(patch).length) await ctx.writeDoc(p.col, p.id, { ...stamp(ctx, patch), updatedAt: ctx.serverTimestamp() }, true);
  return { ok: true };
}

// ---------------------------------------------------------------- entry

async function runGuestData(ctx, params, meta = {}) {
  const op = params.op;
  const p = { ...params, id: typeof params.id === 'string' ? params.id : '' };
  if (!['get', 'query', 'set', 'add'].includes(op) || typeof p.col !== 'string') return no('BAD_REQUEST', 'Unknown request');
  if ((op === 'get' || op === 'set') && !ID.test(p.id)) return no('BAD_REQUEST', 'Bad id');
  const token = typeof p.guestToken === 'string' ? p.guestToken.slice(0, 80) : '';
  const ip = meta.ip || '?';
  const s = token ? await scope(ctx, token) : null;
  if (!s && await api.limited(ctx, 'gd-anon:' + ip, 300, 600)) return no('RATE_LIMITED', 'Too many requests.');
  if (op === 'get') return read(ctx, p, s, meta, token);
  if (op === 'query') return list(ctx, p, s);
  if (s && await api.limited(ctx, 'gd-write:' + token, 150, 600)) return no('RATE_LIMITED', 'Too many requests.');
  return write(ctx, p, s);
}

function registerCloudFunction() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');
  const { defineSecret } = require('firebase-functions/params');
  const PROOF_SECRET = defineSecret('GUEST_PROOF_SECRET');   // salts the rate-limit keys
  return onCall({ region: 'europe-west1', timeoutSeconds: 30, maxInstances: 10, secrets: [PROOF_SECRET] }, async request => {
    try {
      const ctx = api.buildLiveCtx({ proofSecret: PROOF_SECRET.value() });
      return await runGuestData(ctx, request.data || {}, { ip: api.clientIp(request) });
    } catch (err) {
      console.error('[guestData]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });
}

module.exports = { runGuestData, registerCloudFunction };
