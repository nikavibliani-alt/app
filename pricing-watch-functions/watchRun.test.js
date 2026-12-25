'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runWatch } = require('./watchRun');

const at = (iso) => Date.parse(`${iso}+04:00`);
const stamp = (iso) => ({ toMillis: () => at(iso) });
const quiet = { log() {}, error() {} };
const run = (ts, extra = {}) => ({ ts: `${ts}:00`, day: ts.slice(0, 10), ok: true, main_run: false, ...extra });

/** A small stand-in for Firestore: documents by path, the newest run records, and a list of what was written. */
function fakeDb({ runs = [], mac = null, state = null, config = { ownerPhone: '+995 555 12 34 56', urgentPushDevice: 'phone-1' }, fail = false } = {}) {
  const store = { 'mac_runner/status': mac, 'pricing_run_watch/state': state, 'globals/config': config };
  const writes = [];
  const db = {
    writes, store, runs,
    collection: (name) => ({
      doc: (id) => ({
        get: async () => { if (fail) throw new Error('unavailable'); const v = store[`${name}/${id}`]; return { exists: !!v, data: () => v }; },
        set: async (d) => { writes.push({ path: `${name}/${id}`, data: d }); store[`${name}/${id}`] = d; },
      }),
      orderBy: () => ({ limit: () => ({ get: async () => { if (fail) throw new Error('unavailable'); return { docs: db.runs.map((r) => ({ data: () => r })) }; } }) }),
    }),
  };
  return db;
}

function senders({ whatsappOk = true, pushOk = true } = {}) {
  const calls = { whatsapp: [], push: [] };
  return {
    calls,
    sendWhatsApp: async (m) => { calls.whatsapp.push(m); return { ok: whatsappOk }; },
    sendPush: async (m) => { calls.push.push(m); return { ok: pushOk, sent: pushOk ? 1 : 0 }; },
  };
}

const macOffline = { heartbeatAt: stamp('2026-12-25T08:00'), signedIn: 'yes', addonSeen: true };

test('no morning run by noon: one WhatsApp and one urgent push, state saved', async () => {
  const db = fakeDb({ runs: [run('2026-12-24T19:26')], mac: macOffline });
  const s = senders();
  const r = await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.equal(r.action, 'alert');
  assert.equal(s.calls.whatsapp.length, 1);
  assert.equal(s.calls.whatsapp[0].to, '995555123456');                          // digits only
  assert.match(s.calls.whatsapp[0].issue, /The Mac is offline \(last seen 08:00\)\./);
  assert.equal(s.calls.push.length, 1);
  assert.equal(s.calls.push[0].payload.title, 'Prices not checked this morning');
  assert.equal(s.calls.push[0].payload.url, '/checkin-admin?tab=minihotel');
  assert.equal(s.calls.push[0].deviceId, 'phone-1');                              // the owner's own phone
  assert.equal(db.store['pricing_run_watch/state'].alerted, true);
});

test('the next checks: nothing new at +30 minutes, a push-only reminder at +4 hours, "running again" when the run lands', async () => {
  const db = fakeDb({ runs: [run('2026-12-24T19:26')], mac: macOffline });
  const s = senders();
  await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  await runWatch({ db, nowMs: at('2026-12-25T12:45'), ...s, log: quiet });
  assert.equal(s.calls.whatsapp.length, 1);
  assert.equal(s.calls.push.length, 1);
  const rem = await runWatch({ db, nowMs: at('2026-12-25T16:15'), ...s, log: quiet });
  assert.equal(rem.action, 'remind');
  assert.equal(s.calls.whatsapp.length, 1);                                       // WhatsApp only once
  assert.equal(s.calls.push.length, 2);
  db.runs = [run('2026-12-25T17:02', { main_run: true }), ...db.runs];
  const back = await runWatch({ db, nowMs: at('2026-12-25T17:15'), ...s, log: quiet });
  assert.equal(back.action, 'recover');
  assert.equal(s.calls.push[2].payload.title, 'Prices are running again');
  const after = await runWatch({ db, nowMs: at('2026-12-25T17:45'), ...s, log: quiet });
  assert.equal(after.action, 'none');
  assert.equal(s.calls.push.length, 3);
});

test('a good morning run: nothing sent, nothing written', async () => {
  const db = fakeDb({ runs: [run('2026-12-25T11:28', { main_run: true })], mac: macOffline });
  const s = senders();
  const r = await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.equal(r.action, 'none');
  assert.equal(s.calls.whatsapp.length + s.calls.push.length, 0);
  assert.equal(db.writes.length, 0);
});

test('no owner phone set: the push still goes, the alert still counts as sent', async () => {
  const db = fakeDb({ runs: [], mac: macOffline, config: {} });
  const s = senders();
  const r = await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.equal(s.calls.whatsapp.length, 0);
  assert.equal(s.calls.push.length, 1);
  assert.equal(s.calls.push[0].deviceId, null);
  assert.deepEqual(r.delivered, { whatsapp: false, push: true });
  assert.equal(db.store['pricing_run_watch/state'].alerted, true);
});

test('WhatsApp fails but the push works: counted as alerted, and WhatsApp is not retried', async () => {
  const db = fakeDb({ runs: [], mac: macOffline });
  const s = senders({ whatsappOk: false });
  await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.equal(db.store['pricing_run_watch/state'].alerted, true);
  assert.equal(db.store['pricing_run_watch/state'].whatsapp, false);
  await runWatch({ db, nowMs: at('2026-12-25T12:45'), ...s, log: quiet });
  assert.equal(s.calls.whatsapp.length, 1);
});

test('nothing got through: not marked as alerted, so the next check tries again', async () => {
  const db = fakeDb({ runs: [], mac: macOffline });
  const s = senders({ whatsappOk: false, pushOk: false });
  await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.notEqual(db.store['pricing_run_watch/state'].alerted, true);
  const good = senders();
  const r = await runWatch({ db, nowMs: at('2026-12-25T12:45'), ...good, log: quiet });
  assert.equal(r.action, 'alert');
  assert.equal(good.calls.whatsapp.length, 1);
});

test('a run in progress at the first check is waited for, once', async () => {
  const db = fakeDb({ runs: [], mac: { heartbeatAt: stamp('2026-12-25T12:14'), signedIn: 'yes', addonSeen: true, running: true } });
  const s = senders();
  const first = await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.equal(first.action, 'none');
  assert.equal(db.store['pricing_run_watch/state'].deferred, true);
  assert.equal(s.calls.push.length, 0);
});

test('Firestore cannot be read: nothing is sent, and the error is raised so it shows in the logs', async () => {
  const db = fakeDb({ fail: true });
  const s = senders();
  await assert.rejects(runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet }), /unavailable/);
  assert.equal(s.calls.whatsapp.length + s.calls.push.length, 0);
});

test('a missing Mac status document still gives an alert that says so', async () => {
  const db = fakeDb({ runs: [], mac: null });
  const s = senders();
  await runWatch({ db, nowMs: at('2026-12-25T12:15'), ...s, log: quiet });
  assert.match(s.calls.whatsapp[0].issue, /There is no sign of the Mac helper\./);
});
