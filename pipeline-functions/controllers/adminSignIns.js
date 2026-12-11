'use strict';
/**
 * Sign-ins to the owner pages.
 *   adminSignIn       the pages call it right after a Google sign-in, accepted or refused.
 *   adminSignIns      owner: the recent list.
 *   adminSignInAlert  a push for every refused attempt and for a sign-in from a device not seen before.
 * Devices are told apart by an id the browser keeps, not by IP address.
 */
const { isAdmin } = require('../lib/adminAccess');
const { inboxUser } = require('../lib/inboxAccess');
const { LOG, entryFor, noteRefused, deviceId } = require('../lib/signins');

const PAGES = ['admin', 'inbox', 'pricing'];
const SAME_VISIT_MS = 6 * 3600 * 1000;   // a page reload on a known device is not a new line
const ALERTS_PER_HOUR = 30;

const withGoogle = auth => !!(auth && auth.token && auth.token.firebase && auth.token.firebase.sign_in_provider === 'google.com');
const mayEnter = (page, auth) => withGoogle(auth) && (page === 'inbox' ? !!inboxUser(auth) : isAdmin(auth));

/** "iPhone, Safari" from a browser's own description of itself. */
function browserName(agent) {
  const a = String(agent || '');
  const system = /iPhone/.test(a) ? 'iPhone' : /iPad/.test(a) ? 'iPad' : /Android/.test(a) ? 'Android' : /Mac OS X/.test(a) ? 'Mac' : /Windows/.test(a) ? 'Windows' : /Linux/.test(a) ? 'Linux' : '';
  const browser = /Edg\//.test(a) ? 'Edge' : /CriOS|Chrome\//.test(a) ? 'Chrome' : /FxiOS|Firefox\//.test(a) ? 'Firefox' : /Safari\//.test(a) ? 'Safari' : '';
  return [system, browser].filter(Boolean).join(', ') || 'Unknown device';
}

async function runAdminSignIn(ctx, request) {
  const data = request.data || {};
  const page = PAGES.includes(data.page) ? data.page : 'admin';
  const entry = ctx.entry(request, page, { now: ctx.now(), device: data.device });
  if (await ctx.limited('signin-ip:' + entry.ip, 60, 600)) return { ok: false };
  if (!mayEnter(page, request.auth)) {
    await ctx.add({ ...entry, result: 'refused' });
    return { ok: true };
  }
  const earlier = entry.device ? (await ctx.byDevice(entry.device)).filter(r => r.result === 'ok') : [];
  const last = earlier.sort((a, b) => b.ms - a.ms)[0];
  if (last && last.ip === entry.ip && last.email === entry.email && entry.ms - last.ms < SAME_VISIT_MS) return { ok: true };
  await ctx.add({ ...entry, result: 'ok', newDevice: !last });
  return { ok: true };
}

async function runAdminSignInList(ctx, request) {
  if (!mayEnter('admin', request.auth)) {
    await ctx.add({ ...ctx.entry(request, 'sign-in list', { now: ctx.now() }), result: 'refused' });
    throw Object.assign(new Error('Only the owner can see this'), { code: 'permission-denied' });
  }
  const rows = await ctx.recent(40);
  return {
    ok: true,
    signIns: rows.map(r => ({
      ms: r.ms, page: r.page || '', email: r.email || '', ok: r.result === 'ok', newDevice: !!r.newDevice,
      device: browserName(r.agent), deviceTag: deviceId(r.device).slice(0, 6), ip: r.ip || '', country: r.country || '',
    })),
  };
}

/** The phone alert for one new line, if it calls for one. */
async function runAdminSignInAlert(ctx, row) {
  if (!row) return null;
  const where = [browserName(row.agent), row.country].filter(Boolean).join(', ');
  if (row.result === 'refused') {
    const recent = (await ctx.since(ctx.now() - 3600 * 1000)).filter(r => r.result === 'refused').length;
    if (recent > ALERTS_PER_HOUR + 1) return null;
    return ctx.push(recent > ALERTS_PER_HOUR
      ? { title: 'Many refused sign-ins', body: 'More attempts are being refused. See the sign-in list in the admin.', url: '/checkin-admin', tag: 'refused-flood' }
      : { title: 'Refused: ' + (row.page || 'admin'), body: `${row.email || 'not signed in'} · ${where}`, url: '/checkin-admin', tag: 'refused-' + row.ms });
  }
  if (row.newDevice) return ctx.push({ title: 'New device signed in', body: `${row.email} · ${where}`, url: '/checkin-admin', tag: 'new-device-' + row.ms });
  return null;
}

function liveCtx() {
  const { getFirestore } = require('firebase-admin/firestore');
  const api = require('./guestApi');
  const db = getFirestore();
  const rows = snap => snap.docs.map(d => d.data());
  const guestCtx = api.buildLiveCtx({});
  return {
    now: () => Date.now(),
    entry: entryFor,
    limited: (key, max, windowSec) => api.limited(guestCtx, key, max, windowSec),
    add: line => db.collection(LOG).add(line),
    byDevice: async device => rows(await db.collection(LOG).where('device', '==', device).limit(500).get()),
    recent: async max => rows(await db.collection(LOG).orderBy('ms', 'desc').limit(max).get()),
    since: async ms => rows(await db.collection(LOG).where('ms', '>=', ms).get()),
    push: payload => require('../lib/security-push').sendSecurityPush(payload),
  };
}

function registerCloudFunctions() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');
  const { onDocumentCreated } = require('firebase-functions/v2/firestore');
  const { defineSecret } = require('firebase-functions/params');
  const secrets = [defineSecret('VAPID_PUBLIC_KEY'), defineSecret('VAPID_PRIVATE_KEY')];
  const base = { region: 'europe-west1', timeoutSeconds: 30, maxInstances: 3, memory: '256MiB' };
  const call = run => onCall(base, async request => {
    try {
      return await run(liveCtx(), request);
    } catch (err) {
      if (err.code === 'permission-denied') throw new HttpsError('permission-denied', err.message);
      console.error('[adminSignIns]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });
  return {
    adminSignIn: call(runAdminSignIn),
    adminSignIns: call(runAdminSignInList),
    adminSignInAlert: onDocumentCreated({ document: LOG + '/{id}', region: 'europe-west1', secrets, maxInstances: 3 }, async event => {
      await runAdminSignInAlert(liveCtx(), event.data && event.data.data());
    }),
  };
}

module.exports = { runAdminSignIn, runAdminSignInList, runAdminSignInAlert, browserName, noteRefused, registerCloudFunctions };
