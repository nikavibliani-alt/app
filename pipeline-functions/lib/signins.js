'use strict';
/**
 * The record of sign-ins to the owner pages and of refused calls (collection admin_signins, closed to browsers).
 * Writing a line is all any function has to do: one trigger (controllers/adminSignIns.js) sends the phone alerts.
 */
const { countryOf } = require('./country');

const LOG = 'admin_signins';

const text = (v, max) => String(v || '').slice(0, max);
const deviceId = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : '');

/** What a line holds about a callable request. */
function entryFor(request, page, { now = Date.now(), device = '' } = {}) {
  const who = request && request.auth && request.auth.token;
  const raw = (request && request.rawRequest) || {};
  const headers = raw.headers || {};
  const ip = String(headers['x-forwarded-for'] || '').split(',').pop().trim() || raw.ip || '';   // Google adds the real one at the end
  return {
    ms: now, page: text(page, 30), email: text(who && who.email, 120).toLowerCase(), device: deviceId(device),
    agent: text(headers['user-agent'], 200), ip: text(ip, 60), country: countryOf(ip),
  };
}

/** A function refused this caller. Never throws: the refusal itself must still happen. */
async function noteRefused(request, where) {
  try {
    const { getFirestore } = require('firebase-admin/firestore');
    await getFirestore().collection(LOG).add({ ...entryFor(request, where), result: 'refused' });
  } catch (e) {
    console.warn('[signins] could not record a refusal', e && e.message);
  }
}

module.exports = { LOG, entryFor, noteRefused, deviceId };
