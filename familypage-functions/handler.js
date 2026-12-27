'use strict';
// The whole logic of the family elevator page. It can do three things: read the family link's key, read the elevator
// code, note that the page was opened. Nothing a visitor sends is stored or passed on: it is only compared with the key.
const crypto = require('node:crypto');

const KEY = /^[A-Za-z0-9_-]{43}$/;
const LOCK_MS = 10 * 60 * 1000;
const MAX_WRONG = 10;
const MAX_ADDRESSES = 5000;
const NOTE_EVERY_MS = 10 * 60 * 1000;

const same = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// The visitor can send any x-forwarded-for they like; Google adds the real address at the END of it.
const addressOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.ip || '';

const text = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');

// A time in milliseconds, from a number, a numeric string, or a database timestamp saved as an object.
function millis(v) {
  const ms = v && typeof v === 'object'
    ? Number(v._seconds ?? v.seconds) * 1000 + Math.floor(Number(v._nanoseconds ?? v.nanoseconds ?? 0) / 1e6)
    : Number(v);
  return ms > 0 && ms < 1e14 ? ms : null;
}

// The elevator database is open to anyone, so whatever is in it is cut down to three plain values.
function threeFields(data) {
  const d = data || {};
  return {
    code: text(d.display_code, 20) || text(d.code, 20) || text(d.lastCode, 20),
    qr: text(d.qr_code, 300) || text(d.qrCode, 300),
    updatedAt: millis(d.updatedAt),
  };
}

function createHandler({ readKey, readElevator, noteOpened, now = Date.now }) {
  const wrong = new Map();   // address -> { count, until }. One instance only (maxInstances 1), so one list.
  let notedAt = 0;
  let notedKey = '';

  const locked = (who) => {
    const w = wrong.get(who);
    if (w && now() >= w.until) { wrong.delete(who); return false; }
    return Boolean(w && w.count >= MAX_WRONG);
  };

  // A try is counted before anything is waited for, so a burst sent all at once cannot slip past the limit.
  // It is given back if the key turns out to be right, or could not be checked.
  const countTry = (who) => {
    const w = wrong.get(who) || { count: 0, until: now() + LOCK_MS };
    w.count += 1;
    if (w.count === MAX_WRONG) {
      w.until = now() + LOCK_MS;
      console.warn('family page: ten tries from one address, it may be locked for ten minutes');
    }
    if (!wrong.has(who) && wrong.size >= MAX_ADDRESSES) wrong.delete(wrong.keys().next().value);
    wrong.set(who, w);
  };

  const giveBack = (who) => {
    const w = wrong.get(who);
    if (w && --w.count <= 0) wrong.delete(who);
  };

  async function handle(req, res) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Access-Control-Allow-Origin', '*');   // the page runs sandboxed, with no origin of its own
    const nothing = (status) => res.status(status).end();

    if (req.method !== 'POST') return nothing(404);
    const who = addressOf(req);
    if (locked(who)) return nothing(404);

    const sent = req.rawBody && req.rawBody.length === 43 ? req.rawBody.toString('utf8') : '';
    countTry(who);
    if (!KEY.test(sent)) return nothing(404);

    let fields;
    let right = false;
    try {
      const key = await readKey();
      if (!key || !same(sent, String(key))) return nothing(404);
      right = true;
      giveBack(who);
      fields = threeFields(await readElevator());
    } catch (e) {
      if (!right) giveBack(who);
      console.error('family page: could not read:', e && e.message);
      return nothing(503);
    }
    if (!fields.code && !fields.qr) return nothing(503);

    if (sent !== notedKey || now() - notedAt > NOTE_EVERY_MS) {
      notedAt = now();
      notedKey = sent;
      try { await noteOpened(); } catch (e) { console.error('family page: could not note the visit:', e && e.message); }
    }
    return res.status(200).json(fields);
  }

  handle.tracked = () => wrong.size;
  return handle;
}

module.exports = { createHandler };
