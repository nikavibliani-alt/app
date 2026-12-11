'use strict';
/**
 * Which phones get security alerts.
 *   securityDevices              owner: the phones registered for notifications, and which are approved.
 *   securityDeviceSet            owner: turn security alerts on or off for one. The approved phones are told.
 *   securityRegistrationAlert    tells the approved phones when a phone registers that is not approved.
 */
const { isPassportOwner } = require('../lib/passport-owner');
const { entryFor, LOG } = require('../lib/signins');
const { addressKey, sendSecurityPush, SUBSCRIPTIONS, APPROVED } = require('../lib/security-push');
const { browserName } = require('./adminSignIns');

const day = ms => (ms ? new Date(ms + 4 * 3600 * 1000).toISOString().slice(0, 10) : 'unknown date');

async function requireOwner(ctx, request) {
  if (isPassportOwner(request.auth && request.auth.token, ctx.ownerPin)) return;
  await ctx.record({ ...ctx.entry(request, 'security alerts', { now: ctx.now() }), result: 'refused' });
  throw Object.assign(new Error('Only the owner can do this'), { code: 'permission-denied' });
}

async function runSecurityDevices(ctx, request) {
  await requireOwner(ctx, request);
  const approved = await ctx.approvedKeys();
  const mine = String((request.data || {}).address || '');
  const rows = (await ctx.subscriptions()).sort((a, b) => a.created - b.created);
  return {
    ok: true,
    devices: rows.map(r => {
      const key = addressKey(r.subscription);
      return { key, name: browserName(r.userAgent), registered: r.created, refreshed: r.refreshed, approved: approved.has(key), current: !!mine && key === mine };
    }),
  };
}

async function runSecurityDeviceSet(ctx, request) {
  await requireOwner(ctx, request);
  const data = request.data || {};
  const row = (await ctx.subscriptions()).find(r => addressKey(r.subscription) === data.key);
  if (!row || !data.key) return { ok: false, message: 'That registration is not there any more' };
  const on = data.approved === true;
  const what = `${browserName(row.userAgent)}, registered ${day(row.created)}`;
  const notice = { title: on ? 'Security alerts turned on for a phone' : 'Security alerts turned off for a phone', body: what, url: '/checkin-admin', tag: `alerts-${ctx.now()}` };
  if (on) {
    await ctx.approve(data.key, { at: ctx.now(), device: what });
    await ctx.push(notice);
  } else {
    await ctx.push(notice);          // first, so the phone being removed is told as well
    await ctx.revoke(data.key);
  }
  await ctx.record({ ...ctx.entry(request, on ? 'alerts turned on' : 'alerts turned off', { now: ctx.now() }), result: 'ok' });
  return { ok: true };
}

async function runRegistration(ctx, before, after) {
  const was = addressKey(before && before.subscription);
  const is = addressKey(after && after.subscription);
  if (!is || is === was || (await ctx.approvedKeys()).has(is)) return null;
  return ctx.push({
    title: 'A phone registered for notifications',
    body: `${browserName(after.userAgent)}. It gets no security alerts until you turn them on in Admin sign-ins.`,
    url: '/checkin-admin', tag: `registered-${is.slice(0, 12)}`,
  });
}

function liveCtx() {
  const { getFirestore } = require('firebase-admin/firestore');
  const db = getFirestore();
  const millis = v => (v && v.toMillis ? v.toMillis() : v ? Date.parse(v) || 0 : 0);
  return {
    now: () => Date.now(),
    entry: entryFor,
    record: line => db.collection(LOG).add(line),
    subscriptions: async () => (await db.collection(SUBSCRIPTIONS).get()).docs.map(d => {
      const v = d.data() || {};
      return { id: d.id, subscription: v.subscription, userAgent: v.userAgent, created: millis(d.createTime), refreshed: millis(v.updatedAt) || millis(d.updateTime) };
    }),
    approvedKeys: async () => new Set((await db.collection(APPROVED).get()).docs.map(d => d.id)),
    approve: (key, data) => db.collection(APPROVED).doc(key).set(data),
    revoke: key => db.collection(APPROVED).doc(key).delete(),
    push: sendSecurityPush,
  };
}

function registerCloudFunctions() {
  const { onCall, HttpsError } = require('firebase-functions/v2/https');
  const { onDocumentWritten } = require('firebase-functions/v2/firestore');
  const { defineSecret } = require('firebase-functions/params');
  const secrets = [defineSecret('VAPID_PUBLIC_KEY'), defineSecret('VAPID_PRIVATE_KEY')];
  const base = { region: 'europe-west1', timeoutSeconds: 30, maxInstances: 3, memory: '256MiB' };
  const call = (options, run) => onCall(options, async request => {
    try {
      return await run(liveCtx(), request);
    } catch (err) {
      if (err.code === 'permission-denied') throw new HttpsError('permission-denied', err.message);
      console.error('[securityDevices]', err && err.message);
      throw new HttpsError('internal', 'Request failed');
    }
  });
  return {
    securityDevices: call(base, runSecurityDevices),
    securityDeviceSet: call({ ...base, secrets }, runSecurityDeviceSet),
    securityRegistrationAlert: onDocumentWritten({ document: SUBSCRIPTIONS + '/{id}', region: 'europe-west1', secrets, maxInstances: 3 }, async event => {
      const data = side => (side && side.exists ? side.data() : null);
      await runRegistration(liveCtx(), data(event.data && event.data.before), data(event.data && event.data.after));
    }),
  };
}

module.exports = { runSecurityDevices, runSecurityDeviceSet, runRegistration, registerCloudFunctions };
