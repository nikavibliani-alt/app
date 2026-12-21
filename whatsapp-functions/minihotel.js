'use strict';

// MiniHotel for the automatic one-night extension: read one booking, check one
// room, move one checkout. Used only by stayExtensionRunner, which alone gets
// the login (secrets MINIHOTEL_EXTEND_HOTEL / _USER / _PASS).
//
// MiniHotel has no public API for this. The save is the same request its own
// booking page sends (PUT /api/Reservations/{number}, recorded with the owner on
// 21 Dec 2026): the WHOLE booking goes back, so it is always built from a fresh
// read and only the checkout differs. Errors never carry a reply's text: it can
// hold guest data.

const crypto = require('node:crypto');

const LOGIN_URL = 'https://login.minihotel.cloud/login.aspx';
const API = 'https://emea5.hotelpms.cloud';
const SITES = ['minihotel.cloud', 'hotelpms.cloud'];
const TIMEOUT_MS = 30000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const day = (v) => String(v || '').slice(0, 10);
const compact = (ymd) => ymd.replace(/-/g, '');
const dashed = (s) => (/^\d{8}$/.test(String(s || '')) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : day(s));
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ---- The save request --------------------------------------------------------

/** Meals for every night of the stay; a new night has the last night's meal. */
function mealsFor(member, checkin, checkout) {
  const known = new Map((member.mealsByDay || []).map((m) => [m.date, m.meal]));
  let last = member.meal || null;
  const out = [];
  for (let d = checkin; d < checkout; d = addDays(d, 1)) {
    if (known.has(compact(d))) last = known.get(compact(d));
    out.push({ date: compact(d), meal: last });
  }
  return out;
}

/** One room of the booking as MiniHotel's page sends it (its field names differ from the read). */
function roomPayload(m, checkout) {
  const or = (v, empty = null) => v || empty;
  const checkin = day(m.arrival);
  return {
    firstName: or(m.firstName), lastName: or(m.lastName), meal: or(m.meal), mealsByDay: mealsFor(m, checkin, checkout),
    guests: { adults: m.guests?.adults || 0, childs: m.guests?.children || 0, babies: m.guests?.babies || 0, youth: m.guests?.youth || 0 },
    guestDetails: [], manualPrice: or(m.manualTotal), province: or(m.province), email: or(m.email), phone: or(m.phone),
    birthDate: m.birthDate ? day(m.birthDate) : null, idType: or(m.idType), passport: or(m.idNumber), onCreateUpdate: { welcomeNote: null },
    siba: { documentType: m.siba?.documentType ?? null, residenceCountry: m.siba?.residenceCountry ?? null, issuingCountry: m.siba?.issuingCountry ?? null },
    serialId: or(m.serialId), hasTransactions: or(m.hasTransactions), linkToGuestAccount: or(m.linkToGuestAccount),
    eTuristVoucher: [{ number: null, value: null, currency: null }],
    status: or(m.status), country: or(m.country), visitPurpose: or(m.visitPurpose), placeOfOrigin: or(m.placeOfOrigin), destination: or(m.destination), cityOfResidence: or(m.cityOfResidence),
    totalDebit: m.totalDebit ?? null, totalCredit: m.totalCredit ?? null, roomChargeOnMemberFolio: m.roomChargeOnMemberFolio === true, roomChargeInvoiced: m.roomChargeInvoiced === true,
    memberRemarks: or(m.memberRemarks), checkIn: checkin, checkOut: checkout, number: m.room,
  };
}

/** The whole save request for `b` (a fresh read) with the checkout on `checkout`; the price stays as it is. */
function buildSavePayload(b, checkout) {
  const or = (v, empty = '') => v || empty;
  const p = b.pricing || {};
  // The page's own order: a nightly price wins over a total, a discount amount over a percentage.
  const manualPrice = p.manualRate ? { manualPricePerNight: p.manualRate, manualTotal: null } : { manualPricePerNight: null, manualTotal: p.manualTotal || null };
  const discounts = p.discountAmount ? { amount: p.discountAmount } : p.discountPercentage ? { percentage: p.discountPercentage } : {};
  const c = b.creditCard;
  const number = c?.cardNumber ? (c.isEncrypted ? c.cardNumber.slice(-4) : c.cardNumber) : null;
  return {
    reservationId: b.reservationId, guestType: b.guestType || 0, firstName: or(b.firstName), lastName: or(b.lastName), status: or(b.status, 'OK'), idNumber: or(b.idNumber), language: or(b.language, null),
    vatNumber: or(b.vatNumber), companyNumber: or(b.companyNumber), phoneNumber: or(b.phone), email: or(b.email), city: or(b.city), country: String(b.country || '').trim() ? b.country : null, address: or(b.address),
    mealArrangement: or(b.meal, null), source: String(b.source || '').trim() ? b.source : null, agent: null, arrivalTime: b.arrival.slice(11, 16), departureTime: b.departure.slice(11, 16),
    rooms: b.members.map((m) => roomPayload(m, checkout)),
    charges: { priceList: p.priceList || null, vatIncluded: p.vatIncluded === true, manualPrice, discounts },
    remarks: { printed: or(b.remarks?.printed), nonPrinted: or(b.remarks?.nonPrinted), housekeeping: or(b.remarks?.housekeeper), otaRemarks: or(b.remarks?.ota) },
    creditCardDetails: { number, expirationDate: c?.expiryDate || null, cvv: c?.cvv || null, isPelecardLocked: c?.isPelecardLocked ?? false },
    bypassPriceCalculation: true,
    dynamicFields: { dynamicField1: null, dynamicField2: null, dynamicField3: null, dynamicField4: null, dynamicField5: null, ...(b.dynamicFields || {}) },
    cardToken: b.cardToken || null, companyName: or(b.companyName), address2: or(b.address2), state: or(b.state, null), zipCode: or(b.zip), totalDebit: b.totalDebit ?? null, totalCredit: b.totalCredit ?? null,
  };
}

// ---- Before and after ---------------------------------------------------------

// The dates we move, and what MiniHotel makes new on every read.
const IGNORED = new Set(['departure', 'mealsByDay', 'user', 'history', 'linkToMainAccount', 'linkToAgentAccount', 'linkToGuestAccount']);
const clean = (v) => {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).filter((k) => !IGNORED.has(k)).sort().map((k) => [k, clean(v[k])]));
  return typeof v === 'string' ? v.trim() : v ?? null;
};
/** A short hash per field of the booking (no guest data), to see afterwards that nothing but the date changed. */
const fingerprint = (b) => Object.fromEntries(Object.entries(clean(b)).map(([k, v]) => [k, crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12)]));
const changedFields = (before, after) => [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].filter((k) => before?.[k] !== after?.[k]).sort();

/**
 * Is the guest's own room free for the extra night, and is the booking still the
 * one we offered? rows = every booking around that night, b = the booking itself,
 * want = { reservationNumber, room (MiniHotel's name), checkin, checkout, newCheckout }.
 */
function liveCheck(rows, b, want) {
  const no = (reason) => ({ ok: false, reason });
  const mine = rows.filter((r) => r.reservationNumber === want.reservationNumber);
  if (!mine.length) return no('booking_not_found');
  if (mine.length > 1 || (b.members || []).length !== 1) return no('several_rooms');
  const [r] = mine;
  const m = b.members[0];
  if (String(r.status).toUpperCase() === 'CL' || b.status === 'CL' || r.roomNumber !== want.room || m.room !== want.room
    || dashed(r.checkIn) !== want.checkin || dashed(r.checkOut) !== want.checkout || day(b.departure) !== want.checkout || day(m.departure) !== want.checkout || day(m.arrival) !== want.checkin) return no('booking_changed');
  if (b.hasInvoiceIssued) return no('invoice_issued');
  if (b.agentVoucher) return no('agent_booking');
  // Parts of a booking we have never seen saved: sending them back empty would lose them.
  if ((m.guestDetails || []).length || (m.eTuristVoucher || []).length) return no('guest_details');
  const overlap = overlaps(rows, want);
  return overlap ? no(overlap) : { ok: true };
}

/** Another booking on the extra night in that room ('own_room_taken'), or of the category without a room yet ('unassigned_booking'); null when none. */
function overlaps(rows, want) {
  const type = rows.find((r) => r.reservationNumber === want.reservationNumber)?.roomType;
  const night = rows.filter((r) => r.reservationNumber !== want.reservationNumber && String(r.status).toUpperCase() !== 'CL' && dashed(r.checkIn) < want.newCheckout && want.checkout < dashed(r.checkOut));
  if (night.some((r) => r.roomNumber === want.room)) return 'own_room_taken';
  if (night.some((r) => !String(r.roomNumber || '').trim() && (!type || r.roomType === type))) return 'unassigned_booking';
  return null;
}

// ---- The connection ------------------------------------------------------------

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function createMiniHotel({ hotel, user, pass, fetch = globalThis.fetch }) {
  if (!hotel || !user || !pass) throw new Error('MiniHotel sign-in: MINIHOTEL_EXTEND_HOTEL, MINIHOTEL_EXTEND_USER and MINIHOTEL_EXTEND_PASS must be set');
  const jar = {}; // site -> { name: value }
  const siteOf = (url) => {
    const { protocol, hostname } = new URL(url);
    const site = SITES.find((s) => hostname.endsWith(`.${s}`));
    if (protocol !== 'https:' || !site) throw new Error('MiniHotel: unexpected address');
    return site;
  };
  /** One request without following redirects; cookies stay with their own site. */
  const send = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const site = siteOf(url);
    const cookie = Object.entries(jar[site] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(url, { method, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': USER_AGENT, ...(cookie ? { Cookie: cookie } : {}), ...headers } });
    for (const line of res.headers.getSetCookie?.() || []) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      if (at > 0) (jar[site] ||= {})[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
    return res;
  };

  let signedIn = null;
  const signIn = async () => {
    const page = await (await send(LOGIN_URL)).text();
    const field = (id) => {
      const tag = page.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] || '';
      return unescapeHtml(tag.match(/value="([^"]*)"/)?.[1] || '');
    };
    if (!field('__VIEWSTATE')) throw new Error('MiniHotel sign-in failed: the sign-in page has changed');
    const body = new URLSearchParams({
      LoginButton: 'Login', __EVENTARGUMENT: '', __VIEWSTATE: field('__VIEWSTATE'), __VIEWSTATEGENERATOR: field('__VIEWSTATEGENERATOR'), __EVENTVALIDATION: field('__EVENTVALIDATION'),
      txt_hotel_code: hotel, txt_username: user, txt_password: pass, hdd_language: 'en', txt_agent_username: '', txt_agent_password: '',
    }).toString();
    let url = LOGIN_URL;
    let res = await send(url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    for (let i = 0; i < 10 && res.status >= 300 && res.status < 400; i++) {
      url = new URL(res.headers.get('location') || '', url).toString();
      res = await send(url);
    }
    if (res.status !== 200 || !/dashboard/i.test(new URL(url).pathname)) throw new Error('MiniHotel sign-in failed: check the user and password (secrets MINIHOTEL_EXTEND_*)');
  };
  const api = async (path, options = {}) => {
    signedIn ||= signIn();
    await signedIn;
    const res = await send(`${API}${path}`, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
    if (res.status !== 200) throw new Error(`MiniHotel ${options.method || 'GET'} ${path.split('?')[0].replace(/\/\d+$/, '/…')} gave HTTP ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error('MiniHotel gave an answer that is not JSON'); }
  };

  return {
    /** Every booking between two days. */
    list: async (from, to) => {
      const { reservations } = await api(`/api/Reservations?FromDate=${from}T20:00:00.000Z&ToDate=${to}T20:00:00.000Z`);
      if (!Array.isArray(reservations) || !reservations.length) throw new Error('MiniHotel gave no list of bookings');
      return reservations;
    },
    booking: (number) => api(`/api/Reservations/${encodeURIComponent(number)}`),
    roomAvailable: async ({ arrival, departure, room, reservationNumber }) => (await api(`/api/Reservations/RoomAvailable?${new URLSearchParams({ Arrival: compact(arrival), Departure: compact(departure), Room: room, ReservationId: reservationNumber })}`)).available === true,
    save: async (number, payload) => {
      const answer = await api(`/api/Reservations/${encodeURIComponent(number)}`, { method: 'PUT', body: JSON.stringify(payload) });
      if (answer !== 'Ok' && answer?.message !== '') throw new Error('MiniHotel refused the change');
    },
  };
}

module.exports = { buildSavePayload, fingerprint, changedFields, liveCheck, overlaps, createMiniHotel, addDays };
