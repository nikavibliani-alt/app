'use strict';
/**
 * securityWatch: every quarter hour, looks for what the other protections would not show by themselves, and tells the
 * approved phones. It only reads logs, counts and its own two collections.
 *
 *   reads     far more database reading than a busy hour (bulk scraping; a small, targeted copy would not show here)
 *   refused   many database requests being turned away by the rules (someone probing)
 *   files     a passport file read by anything other than the passport functions
 *   searches  many different bookings found by the guest search, in total or by one visitor
 *
 * Runs as passport-vault (it may read the logs, and already holds the push keys).
 */
const HOUR = 3600 * 1000;
const PROJECT = 'sleepy-5c962';
const VAULT = `passport-vault@${PROJECT}.iam.gserviceaccount.com`;

const READS_PER_HOUR = 150000;      // a busy hour is about 40,000; one hour in six weeks went above this
const REFUSED_PER_HOUR = 200;      // the most in the two days before this was written was 154, during the lock-down work
const BOOKINGS_PER_HOUR = 12;
const BOOKINGS_PER_VISITOR = 4;

async function checks(ctx, now, seen) {
  const alerts = [];
  const run = async (name, work) => {
    try { await work(); } catch (e) {
      console.error(`[securityWatch] ${name} check failed:`, e && e.message);
      alerts.push({ kind: 'broken', title: 'A security check is not running', body: `The "${name}" check could not run. Please have it looked at.` });
    }
  };
  await run('reads', async () => {
    const n = await ctx.readsSince(now - HOUR);
    if (n > READS_PER_HOUR) alerts.push({ kind: 'reads', title: 'Unusual database reading', body: `${n.toLocaleString('en-US')} records read in the last hour. A busy hour is about 40,000.` });
  });
  await run('refused', async () => {
    const n = await ctx.refusedSince(now - HOUR);
    if (n > REFUSED_PER_HOUR) alerts.push({ kind: 'refused', title: 'Someone is trying the database', body: `${n} database requests were refused in the last hour.` });
  });
  await run('files', async () => {
    const fresh = (await ctx.passportReadsSince(now - HOUR)).filter(f => !seen.has(f.id));
    if (fresh.length) {
      const who = [...new Set(fresh.map(f => f.who || 'no sign-in'))].slice(0, 2).join(', ');
      alerts.push({ kind: 'files', title: 'Passport file read outside the app', body: `${fresh.length} direct read(s) of stored passport files, by ${who}.`, ids: fresh.map(f => f.id) });
    }
  });
  await run('searches', async () => {
    const found = await ctx.foundSince(now - HOUR);
    const all = new Set(found.map(f => f.booking));
    const per = new Map();
    for (const f of found) per.set(f.address, (per.get(f.address) || new Set()).add(f.booking));
    const most = Math.max(0, ...[...per.values()].map(s => s.size));
    if (all.size > BOOKINGS_PER_HOUR || most > BOOKINGS_PER_VISITOR) {
      alerts.push({ kind: 'searches', title: 'Many bookings found by search', body: `${all.size} different bookings in the last hour${most > BOOKINGS_PER_VISITOR ? `, ${most} of them by one visitor` : ''}.` });
    }
  });
  return alerts;
}

async function runSecurityWatch(ctx) {
  const now = ctx.now();
  const state = (await ctx.readState()) || {};
  const sent = state.sent || {};
  const seen = new Set(state.seen || []);
  const alerts = await checks(ctx, now, seen);
  const told = [];
  for (const { kind, title, body, ids } of alerts) {
    if (kind !== 'files' && sent[kind] && now - sent[kind] <= HOUR) continue;   // already told this hour
    await ctx.push({ title, body, tag: `watch-${kind}-${now}`, url: '/checkin-admin' });
    sent[kind] = now;
    for (const id of ids || []) seen.add(id);
    told.push(kind);
  }
  await ctx.writeState({ ms: now, sent, seen: [...seen].slice(-300) });
  return { ok: true, told };
}

// ---------------------------------------------------------------- live

function liveCtx() {
  const { getFirestore } = require('firebase-admin/firestore');
  const { GoogleAuth } = require('google-auth-library');
  const db = getFirestore();
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  const google = async options => (await (await auth.getClient()).request(options)).data;
  const logs = async (filter, since) => {
    const data = await google({ url: 'https://logging.googleapis.com/v2/entries:list', method: 'POST',
      data: { resourceNames: [`projects/${PROJECT}`], filter: `${filter} AND timestamp>="${new Date(since).toISOString()}"`, pageSize: 1000, orderBy: 'timestamp desc' } });
    return data.entries || [];
  };
  // a Google counter summed since a moment; `result` picks one outcome of a rule evaluation
  const counted = async (metric, since, result) => {
    const filter = `metric.type="${metric}"` + (result ? ` AND metric.labels.result="${result}"` : '');
    const data = await google({ url: `https://monitoring.googleapis.com/v3/projects/${PROJECT}/timeSeries`, params: {
      filter, 'interval.startTime': new Date(since).toISOString(), 'interval.endTime': new Date().toISOString() } });
    return (data.timeSeries || []).reduce((sum, s) => sum + (s.points || []).reduce((a, p) => a + Number(p.value.int64Value || 0), 0), 0);
  };
  return {
    now: () => Date.now(),
    readsSince: since => counted('firestore.googleapis.com/document/read_count', since),
    refusedSince: since => counted('firestore.googleapis.com/rules/evaluation_count', since, 'DENY'),
    passportReadsSince: async since => (await logs(`logName="projects/${PROJECT}/logs/cloudaudit.googleapis.com%2Fdata_access" AND protoPayload.serviceName="storage.googleapis.com" AND protoPayload.methodName="storage.objects.get" AND protoPayload.resourceName:"/objects/passport_uploads/" AND NOT protoPayload.authenticationInfo.principalEmail="${VAULT}" AND NOT protoPayload.status.code>0`, since))
      .map(e => ({ id: e.insertId, who: String((e.protoPayload.authenticationInfo || {}).principalEmail || '').split('@')[0] })),
    foundSince: async since => (await db.collection('search_found').where('at', '>=', since).get()).docs.map(d => d.data()),
    readState: async () => (await db.collection('security_watch').doc('state').get()).data(),
    writeState: async state => {
      await db.collection('security_watch').doc('state').set(state);
      const old = await db.collection('search_found').where('at', '<', Date.now() - 7 * 24 * HOUR).limit(200).get();
      if (!old.empty) { const batch = db.batch(); old.docs.forEach(d => batch.delete(d.ref)); await batch.commit(); }
    },
    push: payload => require('../lib/security-push').sendSecurityPush(payload),
  };
}

function registerCloudFunctions() {
  const { onSchedule } = require('firebase-functions/v2/scheduler');
  const { defineSecret } = require('firebase-functions/params');
  const secrets = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'].map(n => defineSecret(n));
  return {
    securityWatch: onSchedule({ schedule: 'every 15 minutes', region: 'europe-west1', serviceAccount: VAULT, secrets, timeoutSeconds: 120, maxInstances: 1 }, async () => {
      console.log(JSON.stringify(await runSecurityWatch(liveCtx())));
    }),
  };
}

module.exports = { runSecurityWatch, registerCloudFunctions, liveCtx };
