'use strict';

// Is the QR / elevator code on the check-in page current? (owner, 13 Dec)
//
// The Samsung app writes a new code about once a day to the Realtime Database
// (/elevator_code) and Firestore (globals/elevator_code); the check-in page
// shows the newer of the two. Read only here, and only the time of the last
// update, never the code. When it is older than 24 hours 31 minutes, the owner
// gets one urgent alert per stale period, also when no guest asked (5 pushes,
// 5 minutes apart), and a guest with a QR problem gets the "system isn't working"
// message (urgentWait.js). That guest's normal urgent alert then replaces this one.
//
// No schedule of its own: scripts/elevator-monitor.js (every 15 minutes) calls
// whatsappWebhook/qr-check. Pure apart from the injected readers.

const console = require('./logSafe'); // masks phones

const MIN = 60 * 1000;
const RTDB_URL = 'https://sleepy-5c962-default-rtdb.europe-west1.firebasedatabase.app';
const QR_STALE_MS = (24 * 60 + 31) * MIN;
// With only one of the two stores read, the other may be newer: elevatorCodeSync levels them once an hour.
const ONE_STORE_SLACK_MS = 65 * MIN;
// The push: 5 times in total, so 4 repeats after the first (newRepeat in urgentWait.js).
const QR_REPEAT = { everyMs: 5 * MIN, times: 4 };
// The state doc of the alert's repeats (next to the guests' ones in whatsapp_urgent_waits).
const QR_WAIT_ID = 'qr_code';

/** Firestore Timestamp, milliseconds, or milliseconds as text -> ms, else null. */
function toMs(v) {
  const n = typeof v?.toMillis === 'function' ? v.toMillis() : Number(v?.seconds ? v.seconds * 1000 : v);
  return Number.isFinite(n) && n > 1e11 ? n : null;
}

/**
 * { updatedAtMs, stale, ageMs } of the QR code. readFirestore() / readRtdb() -> the
 * stored updatedAt. A time that cannot be read is never "stale": no false alarm.
 */
async function readQrState({ readFirestore, readRtdb, nowMs = Date.now(), timeoutMs = 5000, log = console }) {
  const limited = (p) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });
  const read = async (store, fn) => {
    try { return toMs(await limited(Promise.resolve().then(fn))); } catch (err) { log.warn(`qr watch: ${store} not read (${err?.message || err})`); return null; }
  };
  const times = (await Promise.all([read('Firestore', readFirestore), read('Realtime Database', readRtdb)])).filter((t) => t !== null);
  if (!times.length) return { updatedAtMs: null, ageMs: null, stale: false };
  const updatedAtMs = Math.max(...times);
  const ageMs = nowMs - updatedAtMs;
  return { updatedAtMs, ageMs, stale: ageMs > QR_STALE_MS + (times.length < 2 ? ONE_STORE_SLACK_MS : 0) };
}

const ageText = (ms) => `${Math.floor(ms / (60 * MIN))} h ${Math.floor((ms % (60 * MIN)) / MIN)} min`;

/** The alert's texts: { guest, issue } for WhatsApp, { title, body, url, tag } for the push. */
function qrAlert({ ageMs }) {
  const line = `The QR code has not been updated for ${ageText(ageMs)}. Guests may not be able to open the black door and the elevator.`;
  return {
    whatsapp: { guest: 'Shartava QR code', issue: `URGENT, ${line.charAt(0).toLowerCase()}${line.slice(1)}` },
    push: { title: 'URGENT: QR code not updated', body: line, url: '/checkin-admin', tag: 'wa-qr-code' },
  };
}

/** Once per stale period: the period is named by the last update. */
const staleKey = (updatedAtMs) => `qr_stale_${updatedAtMs}`;

/** Seconds until the code becomes stale when that is before the next check (every 15 minutes), else null. */
function dueSoonSeconds({ ageMs, stale }, withinMs = 16 * MIN) {
  if (stale || ageMs === null) return null;
  const left = QR_STALE_MS - ageMs;
  return left <= withinMs ? Math.ceil(left / 1000) + 5 : null;
}

module.exports = { RTDB_URL, QR_STALE_MS, QR_REPEAT, QR_WAIT_ID, toMs, readQrState, qrAlert, ageText, staleKey, dueSoonSeconds };
