'use strict';
/**
 * staffData: the cleaner page's only way to the database. Same get / query / set / update it used with Firestore
 * (shared/server-db.js); what is allowed is decided here.
 *
 * Who: the token of an active staff link (hk_staff_links). It is told about its own team's ROOMS, not about people:
 * dates, times, head count, "the same guest stays on" and "the guest has left". No names, phones, booking numbers or
 * real record ids (the id of an arrival form is the key to that guest's page). It may mark its rooms done, add damage
 * reports and photos, open the door for an arrival that is due, and say whether the cash of an extension was there.
 */

const crypto = require('crypto');
const api = require('./guestApi');
const { stayLinkStatus } = require('../lib/stay-chain');
const { tbilisiToday, normalizeStayDate } = require('../lib/guest-unlock');
const cash = require('./cashRecords');

const ID = /^[A-Za-z0-9_-]{1,150}$/;
const TOKEN = /^[0-9a-f]{32}$/i;
const LINK_FIELDS = ['active', 'name', 'teamId', 'teamIds', 'canReportDamage', 'lastSeenAt'];
const BOOKING_FIELDS = ['checkin', 'checkout', 'status', 'checkoutTime', 'checkinTime'];
const FORM_FIELDS = ['aptId', 'arrivalDate', 'checkoutDate', 'expectedCheckInWindow', 'expectedCheckInTime', 'guests',
  'guestConfirmedCheckout', 'companionGuest'];
const DONE_FIELDS = ['done', 'roomCode', 'date', 'updatedAt', 'doneBy', 'doneByLinkId', 'doneAt', 'arrivalMirror', 'mirroredFrom', 'mirrorOf', 'source'];
const REPORT_FIELDS = ['reportId', 'roomCode', 'reportDate', 'createdAt', 'clientCreatedAt', 'categories', 'description', 'urgent',
  'photos', 'photoCount', 'roomDoneAt', 'doneBeforeReport', 'claimDeadline', 'checkout'];   // 'guest' is filled in by the server
const REPORT_SHOWN = ['roomCode', 'reportDate', 'clientCreatedAt', 'categories', 'description', 'urgent'];
const CASH_SHOWN = ['roomCode', 'checkout', 'amount', 'currency', 'status'];   // no guest name, no booking number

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

// ---------------------------------------------------------------- people stay on the server

const standIn = (ctx, kind, id) => kind + '_' + crypto.createHmac('sha256', ctx.idKey || 'staff').update(kind + '|' + id).digest('hex').slice(0, 24);
const today = ctx => (ctx.testClock && ctx.testClock.today) || tbilisiToday();
const daysFrom = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const num = v => Math.max(parseInt(String(v == null ? '' : v), 10) || 0, 0);
const headCount = r => num(r.guests) || num(r.guestCount) || num(r.adults) + num(r.children || r.child || r.kids);
const bare = s => String(s || '').replace(/\s+0\d+\s+/, ' ').replace(/\s+/g, ' ').trim();   // room tags like " 02 " out of names
const live = r => String(r.status || '').toUpperCase() !== 'CANCELLED';
// a stored photo address is later shown as a link in the owner's admin: only https is ever stored
const photos_ = list => (Array.isArray(list) ? list : []).filter(p => p && /^https:\/\//i.test(String(p.url || ''))).slice(0, 50);

/** The booking an arrival form belongs to: the one it names, else the same name on the same dates. */
function bookingOf(form, bookings) {
  const ref = form.matchedReservationId;
  if (ref) return (bookings.find(r => r.id === ref || r.reservationNumber === ref) || { id: ref }).id;
  const name = bare(form.nameRoman || form.name).toLowerCase();
  const arrival = normalizeStayDate(form.arrivalDate || '');
  const leaving = normalizeStayDate(form.checkoutDate || '');
  if (!name || !arrival || form.companionGuest) return '';
  const hit = bookings.find(r => live(r) && bare(r.guest).toLowerCase() === name && r.checkin === arrival && (!leaving || !r.checkout || r.checkout === leaving));
  return hit ? hit.id : '';
}

/** Who left the room on or last before that day, for the damage report the owner may claim with. */
async function departingGuest(ctx, roomCode, reportDate) {
  const list = (await ctx.queryWhere('reservations', [['roomCode', '==', roomCode]])).filter(r => live(r) && r.checkout);
  const res = list.filter(r => r.checkout === reportDate).sort((a, b) => String(b.checkin).localeCompare(String(a.checkin)))[0]
    || list.filter(r => r.checkout <= reportDate).sort((a, b) => b.checkout.localeCompare(a.checkout))[0];
  if (!res) return null;
  const forms = (await ctx.queryWhere('checkin_guests', [['arrivalDate', '==', res.checkin]])).filter(f => !f.companionGuest);
  const linked = forms.filter(f => f.matchedReservationId && (f.matchedReservationId === res.id || f.matchedReservationId === res.reservationNumber));
  const form = linked.find(f => f.aptId === roomCode) || linked[0]
    || forms.find(f => !f.matchedReservationId && (f.aptId === roomCode || bare(f.nameRoman || f.name).toLowerCase() === bare(res.guest).toLowerCase())) || null;
  return {
    reservationDocId: res.id, reservationNumber: res.reservationNumber || null, guestName: bare(res.guest) || null, source: res.source || null,
    checkin: res.checkin || null, checkout: res.checkout || null, guestCount: headCount(res) || num(form && form.guests) || null,
    guestFormId: form ? form.id : null,
  };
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
  if (p.col === 'cash_records') {   // cash to collect after an automatic extension, still open, in this link's rooms
    const from = where.length === 1 && where[0][0] === 'checkout' && where[0][1] === '>=' ? String(where[0][2] || '') : '';
    if (!from) return no();
    const open = (await ctx.cash.listOpen()).filter(r => s.has(r.roomCode) && String(r.checkout) >= from);
    return { ok: true, docs: open.map(r => ({ id: standIn(ctx, 'c', r.id), data: pick(r, CASH_SHOWN) })) };
  }
  const fields = QUERIES[p.col];
  if (!fields || !where.length || where.length > 2) return no();
  if (!where.every(([f, op, v]) => fields.includes(f) && ['==', '>=', '<='].includes(op) && typeof v === 'string' && v)) return no();
  const all = await ctx.queryWhere(p.col, where);
  const shown = (list, kind, shape) => ({ ok: true, docs: list.map(d => ({ id: kind ? standIn(ctx, kind, d.id) : d.id, data: api.plain(shape(d)) })) });
  if (p.col === 'reservations') {
    const decisions = Object.fromEntries((await ctx.listDocs('stay_links')).map(l => [l.id, l.status]));
    const staysOn = a => all.some(b => b.roomCode === a.roomCode && b.checkin === a.checkout && ['auto', 'confirmed'].includes(stayLinkStatus(a, b, decisions)));
    return shown(all.filter(d => s.has(d.roomCode)), 'r', d => ({ ...pick(d, BOOKING_FIELDS), roomCode: d.roomCode, guestCount: headCount(d), continues: staysOn(d) }));
  }
  if (p.col === 'checkin_guests') {
    const bookings = await ctx.queryWhere('reservations', [['checkout', '>=', daysFrom(today(ctx), -14)]]);
    return shown(all.filter(d => s.has(d.aptId)), 'f', d => {
      const booking = bookingOf(d, bookings);
      return { ...pick(d, FORM_FIELDS), ...(booking ? { matchedReservationId: standIn(ctx, 'r', booking) } : {}) };
    });
  }
  if (p.col === 'stay_links') return { ok: true, docs: [] };   // the bookings above already say who stays on
  if (p.col === 'hk_damage_reports') {
    return shown(all.filter(d => s.has(d.roomCode)), '', d => ({ ...pick(d, REPORT_SHOWN), photos: (d.photos || []).map(x => pick(x, ['url', 'name'])) }));
  }
  return shown(all.filter(d => s.has(d.roomCode)), '', ({ id, doneByLinkId, ...d }) => d);   // cleaning status, without another link's key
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
  if (col === 'cash_records') {   // "Found" / "Not found": the status only, never before the check-out day
    if (p.op !== 'update' || !['found', 'not_found'].includes(data.status)) return no();
    const rec = (await ctx.cash.listOpen()).find(r => standIn(ctx, 'c', r.id) === id);
    if (!rec || !s.has(rec.roomCode) || String(rec.checkout) > today(ctx)) return no();
    await cash.setCashStatus(ctx.cash, { id: rec.id, status: data.status, by: s.link.name || '', allowed: r => s.has(r.roomCode) });
    return { ok: true };
  }
  if (col === 'hk_status') {
    const room = id.slice(0, id.lastIndexOf('_'));
    if (!s.has(room) || (data.roomCode && data.roomCode !== room) || !merge) return no();
    const patch = pick(data, DONE_FIELDS);
    if (p.op === 'update') for (const k of Object.keys(patch)) delete patch[k];   // update only adds ready photos
    if (patch.done === true && patch.doneBy !== undefined) { patch.doneBy = s.link.name || ''; patch.doneByLinkId = s.token; }
    const photos = data.readyPhotos && data.readyPhotos.__arrayUnion;
    if (photos_(photos).length) patch.readyPhotos = { __arrayUnion: photos_(photos) };
    if (!Object.keys(patch).length) return no();
    await ctx.writeDoc(col, id, values(ctx, patch), true);
    return { ok: true };
  }
  if (col === 'checkin_guests') {
    if (p.op !== 'update' || data.manualUnlock !== true) return no();
    const due = await ctx.queryWhere(col, [['arrivalDate', '>=', daysFrom(today(ctx), -30)], ['arrivalDate', '<=', today(ctx)]]);
    const form = due.find(f => standIn(ctx, 'f', f.id) === id);
    if (!form || !s.has(form.aptId)) return no();
    await ctx.writeDoc(col, form.id, { manualUnlock: true, unlockedAt: ctx.serverTimestamp() }, true);
    return { ok: true };
  }
  if (col === 'hk_damage_reports') {
    if (s.link.canReportDamage === false) return no();
    const existing = await ctx.getDocData(col, id);
    if (p.op === 'set' && !merge) {
      if (existing || !s.has(data.roomCode)) return no();
      const record = { ...pick(data, REPORT_FIELDS), ...(data.photos !== undefined ? { photos: photos_(data.photos) } : {}), guest: await departingGuest(ctx, data.roomCode, String(data.reportDate || today(ctx))),
        reportedBy: { name: s.link.name || '', linkId: s.token }, status: 'open' };
      await ctx.writeDoc(col, id, values(ctx, record), false);
      return { ok: true };
    }
    if (!existing || !s.has(existing.roomCode) || p.op !== 'update') return no();
    const photos = photos_(data.photos && data.photos.__arrayUnion);
    if (!photos.length) return no();
    await ctx.writeDoc(col, id, values(ctx, { photos: { __arrayUnion: photos }, photoCount: { __increment: photos.length } }), true);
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
    idKey: secret,   // makes the stand-in ids
    cash: cash.buildLiveCtx(),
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
