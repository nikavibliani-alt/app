'use strict';
// One check of "no good morning run by noon": read, decide (watchLogic.js), send, remember. The database and the two senders are
// passed in, so the whole path runs in tests with stand-ins.
//
// Reads only: pricing_calm_runs (the newest records, GitHub and Mac runs alike), mac_runner/status (why the Mac did not run),
// globals/config (the owner's phone and the phone for urgent pushes). Writes only pricing_run_watch/state (the day's memory).

const { decide, stateAfter, ADMIN_URL } = require('./watchLogic');

const RUNS_KEPT = 40;          // the newest run records; a day has well under 20
const digits = (v) => String(v || '').replace(/\D/g, '');

/**
 * @param db            Firestore-like: collection(name).doc(id).get()/set(), collection(name).orderBy(f, dir).limit(n).get()
 * @param nowMs         the time of this check
 * @param sendWhatsApp  ({ to, issue }) -> { ok }
 * @param sendPush      ({ payload, deviceId }) -> { ok }
 * @returns { action, reason, delivered }; throws if Firestore cannot be read (nothing is sent then)
 */
async function runWatch({ db, nowMs, sendWhatsApp, sendPush, log = console }) {
  const [runsSnap, macSnap, stateSnap] = await Promise.all([
    db.collection('pricing_calm_runs').orderBy('ts', 'desc').limit(RUNS_KEPT).get(),
    db.collection('mac_runner').doc('status').get(),
    db.collection('pricing_run_watch').doc('state').get(),
  ]);
  const runs = runsSnap.docs.map((d) => d.data());
  const mac = macSnap.exists ? macSnap.data() : null;
  const stored = stateSnap.exists ? stateSnap.data() : null;

  const d = decide({ runs, mac, state: stored, nowMs });
  if (d.action === 'none') {
    if (d.state.deferred && !(stored && stored.deferred && stored.day === d.state.day)) await db.collection('pricing_run_watch').doc('state').set(d.state);
    log.log('pricing run watch: nothing to send');
    return { action: 'none' };
  }

  const config = (await db.collection('globals').doc('config').get()).data() || {};
  const to = digits(config.ownerPhone);
  const delivered = { whatsapp: false, push: false };
  if (d.whatsapp && to) delivered.whatsapp = !!(await sendWhatsApp({ to, issue: d.issue })).ok;
  if (d.push) {
    const payload = { title: d.title, body: d.body.slice(0, 200), url: d.url || ADMIN_URL, tag: d.tag };
    delivered.push = !!(await sendPush({ payload, deviceId: config.urgentPushDevice || null })).ok;
  }
  const next = stateAfter(d.action, d.state, nowMs, delivered, d.reasonCode);
  await db.collection('pricing_run_watch').doc('state').set(next);
  log.log(`pricing run watch: ${d.action} (${d.reasonCode || 'run done'}) | WhatsApp ${delivered.whatsapp ? 'sent' : (d.whatsapp ? 'not sent' : 'not needed')} | push ${delivered.push ? 'sent' : 'not sent'}`);
  return { action: d.action, reason: d.reasonCode || null, delivered };
}

module.exports = { runWatch };
