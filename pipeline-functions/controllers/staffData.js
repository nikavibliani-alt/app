'use strict';
/**
 * staffData: the cleaner page's only way to the database. Same get / query / set / update it used with Firestore
 * (shared/server-db.js); what is allowed is decided here.
 *
 * Who: the token of an active staff link (hk_staff_links). It sees its own team's rooms: bookings (names, no
 * phone or email; the phone is replaced by a stand-in that only tells "same phone" apart), arrival forms without
 * contact or passport, cleaning status, damage reports, back-to-back answers. It may mark its rooms done, add
 * damage reports and photos, and open the door for an arrival that is due.
 */

const api = require('./guestApi');
const { stayPhone } = require('../lib/stay-chain');
const { tbilisiToday, normalizeStayDate } = require('../lib/guest-unlock');

const ID = /^[A-Za-z0-9_-]{1,150}$/;
const TOKEN = /^[0-9a-f]{32}$/i;
const LINK_FIELDS = ['active', 'name', 'teamId', 'teamIds', 'canReportDamage', 'lastSeenAt'];
const RES_FIELDS = ['roomCode', 'room', 'checkin', 'checkout', 'status', 'checkoutTime', 'checkinTime', 'guest', 'guests', 'guestCount',
  'adults', 'children', 'child', 'kids', 'reservationNumber', 'source', 'firstName', 'lastName'];
const FORM_FIELDS = ['aptId', 'arrivalDate', 'checkoutDate', 'expectedCheckInWindow', 'expectedCheckInTime', 'guests',
  'guestConfirmedCheckout', 'name', 'nameRoman', 'matchedReservationId', 'companionGuest'];
const DONE_FIELDS = ['done', 'roomCode', 'date', 'updatedAt', 'doneBy', 'doneByLinkId', 'doneAt', 'arrivalMirror', 'mirrorOf', 'source'];
const REPORT_FIELDS = ['reportId', 'roomCode', 'reportDate', 'createdAt', 'clientCreatedAt', 'categories', 'description', 'urgent',
  'photos', 'photoCount', 'guest', 'roomDoneAt', 'doneBeforeReport', 'claimDeadline', 'checkout'];

const no = (errorCode = 'FORBIDDEN', message = 'Not allowed') => ({ ok: false, errorCode, message });
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj && obj[k] !== undefined).map(k => [k, obj[k]]));
const found = (id, data) => ({ ok: true, doc: data ? { id, data: api.plain(data) } : null });
const rows = (list, shape) => ({ ok: true, docs: list.map(({ id, ...d }) => ({ id, data: api.plain(shape(d)) })) });

/** {__serverTimestamp}, {__arrayUnion}, {__increment} from the page become the database's own operations. */
function values(ctx, v, depth = 0) {
  if (v == null || typeof v !== 'object') return v;
  if (v.__serverTimestamp === true) return ctx.serverTimestamp();
  if (depth > 5) return null;
  if (Array.isArray(v.__arrayUnion)) return ctx.arrayUnion(v.__arrayUnion);
  if (typeof v.__increment === 'number') return ctx.increment(v.__increment);
  if (Array.isArray(v)) return v.map(x => values(ctx, x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, values(ctx, x, depth + 1)]));
}

/** The link, its team's room codes, and the shared housekeeping settings. */
async function scope(ctx, token) {
  if (!TOKEN.test(token)) return null;
  const link = await ctx.getDocData('hk_staff_links', token.toLowerCase());
  if (!link || link.active !== true) return null;
  const cfg = (await ctx.getDocData('checkin_admin', 'config')) || {};
  const hk = cfg.hkSettings || {};
  const teamIds = (Array.isArray(link.teamIds) && link.teamIds.length ? link.teamIds : [link.teamId]).filter(Boolean).map(String);
  let teams = Array.isArray(hk.teams) ? hk.teams : [];
  if (!teams.length) {   // no teams saved yet: the page's own default, one team per building
    const rooms = (await ctx.listDocs('checkin_rooms')).filter(r => r.showInHk !== false);
    const site = c => (/^(orb-|tab-)/i.test(c) ? 'centre' : /^vgl-/i.test(c) ? 'vgl' : /^xcv-/i.test(c) ? 'xcv' : c === 'abashidze' ? 'abashidze' : 'shartava');
    teams = ['shartava', 'centre', 'vgl', 'xcv', 'abashidze'].map(id => ({ id, roomCodes: rooms.filter(r => site(r.id) === id).map(r => r.id) }));
  }
  const codes = new Set(teams.filter(t => teamIds.includes(String(t.id))).flatMap(t => t.roomCodes || []).map(c => String(c).toLowerCase()));
  return { token: token.toLowerCase(), link, cfg, has: room => !!room && codes.has(String(room).toLowerCase()) };
}

// ---------------------------------------------------------------- reading

async function read(ctx, p, s) {
  if (p.col === 'hk_staff_links') return p.id === s.token ? found(p.id, pick(s.link, LINK_FIELDS)) : no();
  if (p.col === 'checkin_admin') return p.id === 'config' ? found(p.id, pick(s.cfg, ['hkSettings', 'categoryCapacity'])) : no();
  if (p.col === 'checkin_apartments') {
    const apt = s.has(p.id) ? await ctx.getDocData(p.col, p.id) : null;
    return found(p.id, apt ? pick(apt, ['normalCapacity']) : null);
  }
  return no();
}

/** Only the queries the board makes: one or two range / equality filters on the field that collection is read by. */
const QUERIES = {
  reservations: ['checkout', 'roomCode'],
  checkin_guests: ['arrivalDate', 'checkoutDate', 'aptId'],
  hk_damage_reports: ['reportDate'],
  stay_links: ['nextCheckin'],
  hk_status: ['date'],
};

async function list(ctx, p, s) {
  if (p.col === 'checkin_rooms') return rows(await ctx.listDocs(p.col), d => pick(d, ['site', 'displayName', 'showInHk', 'active', 'sortOrder', 'roomCode']));
  const where = Array.isArray(p.where) ? p.where : [];
  const fields = QUERIES[p.col];
  if (!fields || !where.length || where.length > 2) return no();
  if (!where.every(([f, op, v]) => fields.includes(f) && ['==', '>=', '<='].includes(op) && typeof v === 'string' && v)) return no();
  const all = await ctx.queryWhere(p.col, where);
  if (p.col === 'reservations') {
    return rows(all.filter(d => s.has(d.roomCode)), d => {
      const out = pick(d, RES_FIELDS);
      const phone = stayPhone(d);
      if (phone) out.phone = ctx.pseudonym(phone);
      return out;
    });
  }
  if (p.col === 'checkin_guests') return rows(all.filter(d => s.has(d.aptId)), d => pick(d, FORM_FIELDS));
  if (p.col === 'stay_links') return rows(all, d => pick(d, ['status']));
  return rows(all.filter(d => s.has(d.roomCode)), d => d);   // damage reports and cleaning status carry no contact data
}

// ---------------------------------------------------------------- writing

async function write(ctx, p, s, data) {
  const { col, id } = p;
  const merge = p.op === 'update' || p.merge === true;
  if (col === 'hk_staff_links') {
    if (id !== s.token) return no();
    await ctx.writeDoc(col, id, { lastSeenAt: ctx.serverTimestamp() }, true);
    return { ok: true };
  }
  if (col === 'hk_status') {
    const room = id.slice(0, id.lastIndexOf('_'));
    if (!s.has(room) || (data.roomCode && data.roomCode !== room) || !merge) return no();
    const patch = pick(data, DONE_FIELDS);
    if (p.op === 'update') for (const k of Object.keys(patch)) delete patch[k];   // update only adds ready photos
    if (patch.done === true && patch.doneBy !== undefined) { patch.doneBy = s.link.name || ''; patch.doneByLinkId = s.token; }
    const photos = data.readyPhotos && data.readyPhotos.__arrayUnion;
    if (Array.isArray(photos)) patch.readyPhotos = { __arrayUnion: photos.slice(0, 50) };
    if (!Object.keys(patch).length) return no();
    await ctx.writeDoc(col, id, values(ctx, patch), true);
    return { ok: true };
  }
  if (col === 'checkin_guests') {
    if (p.op !== 'update' || data.manualUnlock !== true) return no();
    const form = await ctx.getDocData(col, id);
    const arrival = form && normalizeStayDate(form.arrivalDate || '');
    const today = (ctx.testClock && ctx.testClock.today) || tbilisiToday();
    if (!form || !s.has(form.aptId) || !arrival || arrival > today) return no();
    await ctx.writeDoc(col, id, { manualUnlock: true, unlockedAt: ctx.serverTimestamp() }, true);
    return { ok: true };
  }
  if (col === 'hk_damage_reports') {
    if (s.link.canReportDamage === false) return no();
    const existing = await ctx.getDocData(col, id);
    if (p.op === 'set' && !merge) {
      if (existing || !s.has(data.roomCode)) return no();
      const record = { ...pick(data, REPORT_FIELDS), reportedBy: { name: s.link.name || '', linkId: s.token }, status: 'open' };
      await ctx.writeDoc(col, id, values(ctx, record), false);
      return { ok: true };
    }
    if (!existing || !s.has(existing.roomCode) || p.op !== 'update') return no();
    const photos = data.photos && data.photos.__arrayUnion;
    if (!Array.isArray(photos) || !photos.length) return no();
    await ctx.writeDoc(col, id, values(ctx, { photos: { __arrayUnion: photos.slice(0, 50) }, photoCount: { __increment: photos.length } }), true);
    return { ok: true };
  }
  return no();
}

// ---------------------------------------------------------------- entry

async function runStaffData(ctx, params, meta = {}) {
  const op = params.op;
  const p = { ...params, id: typeof params.id === 'string' ? params.id : '' };
  if (!['get', 'query', 'set', 'update'].includes(op) || typeof p.col !== 'string') return no('BAD_REQUEST', 'Unknown request');
  if (op !== 'query' && !ID.test(p.id)) return no('BAD_REQUEST', 'Bad id');
  const token = typeof p.staffToken === 'string' ? p.staffToken.slice(0, 40) : '';
  const s = await scope(ctx, token);
  if (!s) {
    if (await api.limited(ctx, 'staff-bad:' + (meta.ip || '?'), 60, 600)) return no('RATE_LIMITED', 'Too many requests.');
    // a link that was turned off must be able to find that out, so the page can say so
    if (op === 'get' && p.col === 'hk_staff_links' && p.id === token && TOKEN.test(token)) {
      const link = await ctx.getDocData(p.col, token.toLowerCase());
      return found(p.id, link ? { active: false } : null);
    }
    return no();
  }
  if (op === 'get') return read(ctx, p, s);
  if (op === 'query') return list(ctx, p, s);
  const data = p.data && typeof p.data === 'object' && !Array.isArray(p.data) ? p.data : null;
  if (!data || JSON.stringify(data).length > 60000) return no();
  return write(ctx, p, s, data);
}

// Bookings and rooms are never written by cleaners, so one read serves every poll for a short while.
const cache = new Map();
async function cached(key, ms, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = await load();
  if (cache.size > 100) cache.clear();
  cache.set(key, { at: Date.now(), value });
  return value;
}

function liveCtx(secret) {
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const crypto = require('crypto');
  const base = api.buildLiveCtx({ proofSecret: secret });
  const db = getFirestore();
  const rows_ = snap => snap.docs.map(d => ({ id: d.id, ...d.data() }));
  return {
    ...base,
    queryWhere: async (c, filters) => {
      const run = async () => rows_(await filters.reduce((q, [f, op, v]) => q.where(f, op, v), db.collection(c)).get());
      return c === 'reservations' ? cached(c + JSON.stringify(filters), 60000, run) : run();
    },
    listDocs: async c => cached('all:' + c, 120000, async () => rows_(await db.collection(c).get())),
    arrayUnion: items => FieldValue.arrayUnion(...items),
    increment: n => FieldValue.increment(n),
    // 12 digits that stand for a phone number: equal numbers stay equal, the number itself cannot be read back
    pseudonym: phone => '1' + String(BigInt('0x' + crypto.createHmac('sha256', secret).update(phone).digest('hex').slice(0, 14)) % 100000000000n).padStart(11, '0'),
  };
}

function registerCloudFunction() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');
  const { defineSecret } = require('firebase-functions/params');
  const SECRET = defineSecret('GUEST_PROOF_SECRET');
  return onCall({ region: 'europe-west1', timeoutSeconds: 30, maxInstances: 5, secrets: [SECRET] }, async request => {
    try {
      return await runStaffData(liveCtx(SECRET.value()), request.data || {}, { ip: api.clientIp(request) });
    } catch (err) {
      console.error('[staffData]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });
}

module.exports = { runStaffData, registerCloudFunction };
