'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./watchLogic');

const at = (iso) => Date.parse(`${iso}+04:00`);                 // Tbilisi clock time
const stamp = (iso) => ({ toMillis: () => at(iso) });           // a Firestore time
const run = (ts, extra = {}) => ({ ts: `${ts}:00`, day: ts.slice(0, 10), ok: true, main_run: false, ...extra });

// What the Mac helper writes (field names as found in mac_runner/status on 25 Dec).
const macOn = (now, extra = {}) => ({ heartbeatAt: stamp(now), signedIn: 'yes', addonSeen: true, ...extra });

const NOON_CHECK = at('2026-12-25T12:15');

test('Tbilisi clock: day, hour and minute', () => {
  assert.deepEqual(L.tbilisiParts(Date.parse('2026-12-25T08:15:00Z')), { day: '2026-12-25', hour: 12, minute: 15 });
  assert.deepEqual(L.tbilisiParts(Date.parse('2026-12-24T20:30:00Z')), { day: '2026-12-25', hour: 0, minute: 30 });
});

test('a good morning run: first run after 09:00, not failed (GitHub and Mac runs are the same records)', () => {
  assert.equal(L.isGoodMain(run('2026-12-25T11:28', { main_run: true })), true);
  assert.equal(L.isGoodMain(run('2026-12-25T11:28', { main_run: true, ok: undefined })), true);
  assert.equal(L.isGoodMain(run('2026-12-25T09:01', { main_run: true, ok: false, failed: true })), false);
  assert.equal(L.isGoodMain(run('2026-12-25T09:01', { main_run: true, failed: true })), false);
  assert.equal(L.isGoodMain(run('2026-12-25T00:02', { urgent: true })), false);   // a cancellation check is not the morning run
  assert.equal(L.isGoodMain(run('2026-12-25T04:01')), false);                      // a night run is not the morning run
});

test('no check before 12:00 and none after the last check hour', () => {
  const none = (iso) => L.decide({ runs: [], mac: macOn(iso), state: null, nowMs: at(iso) }).action;
  assert.equal(none('2026-12-25T11:45'), 'none');
  assert.equal(none('2026-12-25T22:15'), 'none');
  assert.equal(none('2026-12-25T03:15'), 'none');
  assert.equal(none('2026-12-25T12:15'), 'alert');
  assert.equal(none('2026-12-25T21:45'), 'alert');
});

test('a good morning run today: nothing to say', () => {
  const runs = [run('2026-12-25T11:28', { main_run: true }), run('2026-12-24T19:21', { main_run: true })];
  const d = L.decide({ runs, mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK });
  assert.equal(d.action, 'none');
});

test('no good morning run by noon: alert, WhatsApp and push, with the reason', () => {
  const runs = [run('2026-12-24T19:26'), run('2026-12-24T19:21', { main_run: true })];
  const d = L.decide({ runs, mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK });
  assert.equal(d.action, 'alert');
  assert.equal(d.whatsapp, true);
  assert.equal(d.push, true);
  assert.match(d.issue, /^No good price run today by 12:00\./);
  assert.match(d.issue, /Last good run: 24 Dec 19:26\./);
  assert.equal(d.title, 'Prices not checked this morning');
  assert.equal(d.url, '/checkin-admin?tab=minihotel');
});

test('a failed or cancellation-only morning does not count as done', () => {
  const failed = [run('2026-12-25T09:01', { main_run: true, ok: false, failed: true, error: 'RuntimeError' })];
  assert.equal(L.decide({ runs: failed, mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK }).action, 'alert');
  const urgentOnly = [run('2026-12-25T00:02', { urgent: true }), run('2026-12-25T04:01')];
  assert.equal(L.decide({ runs: urgentOnly, mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK }).action, 'alert');
});

test('yesterday\'s morning run does not count for today', () => {
  const runs = [run('2026-12-24T19:21', { main_run: true })];
  assert.equal(L.decide({ runs, mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK }).action, 'alert');
});

test('last good run: today if any, else the newest one before, else a plain "none found"', () => {
  assert.equal(L.lastGoodText([run('2026-12-25T04:01'), run('2026-12-25T09:01', { ok: false, failed: true })], '2026-12-25'), '04:01');
  assert.equal(L.lastGoodText([run('2026-12-24T19:26')], '2026-12-25'), '24 Dec 19:26');
  assert.equal(L.lastGoodText([], '2026-12-25'), '');
  const none = L.decide({ runs: [], mac: macOn('2026-12-25T12:14'), state: null, nowMs: NOON_CHECK });
  assert.match(none.issue, /No good run found\./);
});

// ---- why the Mac did not run

test('reason: the Mac is offline', () => {
  const r = L.macReason({ heartbeatAt: stamp('2026-12-24T19:31'), signedIn: 'yes', addonSeen: true }, NOON_CHECK);
  assert.equal(r.code, 'offline');
  assert.equal(r.text, 'The Mac is offline (last seen 24 Dec 19:31).');
});

test('reason: the helper reported 90 seconds ago counts as online, 3 minutes ago as offline', () => {
  assert.notEqual(L.macReason(macOn('2026-12-25T12:13:30'), NOON_CHECK).code, 'offline');
  assert.equal(L.macReason(macOn('2026-12-25T12:11'), NOON_CHECK).code, 'offline');
});

test('reason: MiniHotel is signed out, with the time since', () => {
  const r = L.macReason(macOn('2026-12-25T12:14', { signedIn: 'needs', needsSince: stamp('2026-12-24T20:17') }), NOON_CHECK);
  assert.equal(r.code, 'signed_out');
  assert.equal(r.text, 'The Mac is on, but MiniHotel is signed out since 24 Dec 20:17.');
});

test('reason: MiniHotel shows the human check', () => {
  const r = L.macReason(macOn('2026-12-25T12:14', { signedIn: 'needs', needsReason: 'human check', needsSince: stamp('2026-12-25T08:05') }), NOON_CHECK);
  assert.equal(r.code, 'human_check');
  assert.equal(r.text, 'The Mac is on, but MiniHotel shows the human check since 08:05.');
});

test('reason: needsSince left over from yesterday is ignored when the Mac is signed in again', () => {
  const r = L.macReason(macOn('2026-12-25T12:14', { needsSince: stamp('2026-12-24T20:17'), needsReason: 'signed out',
    lastPrices: { at: stamp('2026-12-24T19:26'), ok: true } }), NOON_CHECK);
  assert.equal(r.code, 'signed_in_no_run');
  assert.doesNotMatch(r.text, /signed out|20:17/);
  assert.equal(r.text, 'The Mac is on and signed in, but no morning price run was saved. Its last price run was 24 Dec 19:26.');
});

test('reason: signed in but the last price run failed', () => {
  const r = L.macReason(macOn('2026-12-25T12:14', { lastPrices: { at: stamp('2026-12-25T09:40'), ok: false } }), NOON_CHECK);
  assert.equal(r.text, 'The Mac is on and signed in, but no morning price run was saved. Its last price run was 09:40 and it failed.');
});

test('reason: signed in and no price run ever recorded', () => {
  assert.equal(L.macReason(macOn('2026-12-25T12:14'), NOON_CHECK).text, 'The Mac is on and signed in, but it has not recorded a price run.');
});

test('reason: Chrome, the add-on, MiniHotel not open, MiniHotel not reachable', () => {
  assert.equal(L.macReason(macOn('2026-12-25T12:14', { signedIn: 'nochrome' }), NOON_CHECK).text, 'The Mac is on, but Chrome is not answering or the MiniHotel add-on is off.');
  assert.equal(L.macReason(macOn('2026-12-25T12:14', { addonSeen: false }), NOON_CHECK).code, 'no_chrome');   // the add-on not seen wins over the sign-in
  assert.equal(L.macReason(macOn('2026-12-25T12:14', { signedIn: 'notab' }), NOON_CHECK).text, 'The Mac is on, but MiniHotel is not open in Chrome.');
  assert.equal(L.macReason(macOn('2026-12-25T12:14', { signedIn: 'unreachable' }), NOON_CHECK).text, 'The Mac is on, but MiniHotel could not be reached.');
});

test('reason: sign-in not known yet, no heartbeat at all, no status document', () => {
  assert.equal(L.macReason(macOn('2026-12-25T12:14', { signedIn: undefined }), NOON_CHECK).code, 'signin_unknown');
  assert.equal(L.macReason({ signedIn: 'yes' }, NOON_CHECK).code, 'no_heartbeat');
  assert.equal(L.macReason(null, NOON_CHECK).code, 'no_status');
  assert.equal(L.macReason(null, NOON_CHECK).text, 'There is no sign of the Mac helper.');
});

test('the alert puts the Mac reason in the message', () => {
  const mac = macOn('2026-12-25T12:14', { signedIn: 'needs', needsSince: stamp('2026-12-24T20:17') });
  const d = L.decide({ runs: [], mac, state: null, nowMs: NOON_CHECK });
  assert.match(d.issue, /The Mac is on, but MiniHotel is signed out since 24 Dec 20:17\./);
  assert.match(d.body, /signed out/);
  assert.equal(d.reasonCode, 'signed_out');
});

// ---- not nagging

test('a run in progress is given one more check before the alert', () => {
  const mac = macOn('2026-12-25T12:14', { running: true });
  const first = L.decide({ runs: [], mac, state: null, nowMs: NOON_CHECK });
  assert.equal(first.action, 'none');
  assert.equal(first.state.deferred, true);
  const second = L.decide({ runs: [], mac: macOn('2026-12-25T12:44', { running: true }), state: first.state, nowMs: at('2026-12-25T12:45') });
  assert.equal(second.action, 'alert');
});

test('once alerted, the same problem is not sent again at the next check', () => {
  const sent = L.stateAfter('alert', { day: '2026-12-25' }, NOON_CHECK, { whatsapp: true, push: true }, 'offline');
  const d = L.decide({ runs: [], mac: macOn('2026-12-25T12:44'), state: sent, nowMs: at('2026-12-25T12:45') });
  assert.equal(d.action, 'none');
});

test('a reminder (push only) about 4 hours later, at most 3 a day', () => {
  let st = L.stateAfter('alert', { day: '2026-12-25' }, NOON_CHECK, { whatsapp: true, push: true }, 'offline');
  assert.equal(L.decide({ runs: [], mac: null, state: st, nowMs: at('2026-12-25T16:10') }).action, 'none');
  assert.equal(L.decide({ runs: [], mac: null, state: st, nowMs: at('2026-12-25T16:14:58') }).action, 'remind');   // the scheduler may start a few seconds early
  const r = L.decide({ runs: [], mac: null, state: st, nowMs: at('2026-12-25T16:15') });
  assert.equal(r.action, 'remind');
  assert.equal(r.whatsapp, false);
  assert.equal(r.push, true);
  assert.equal(r.title, 'Prices still not checked');
  st = L.stateAfter('remind', st, at('2026-12-25T16:15'), { push: true });
  assert.equal(st.reminders, 1);
  assert.equal(L.decide({ runs: [], mac: null, state: st, nowMs: at('2026-12-25T20:15') }).action, 'remind');
  const capped = { ...st, reminders: 3, lastSentMs: at('2026-12-25T12:15') };
  assert.equal(L.decide({ runs: [], mac: null, state: capped, nowMs: at('2026-12-25T21:45') }).action, 'none');
});

test('when the morning run finally comes after an alert: one push, "running again", never twice', () => {
  const st = L.stateAfter('alert', { day: '2026-12-24' }, at('2026-12-24T12:15'), { whatsapp: true, push: true }, 'offline');
  const runs = [run('2026-12-24T19:26'), run('2026-12-24T19:21', { main_run: true })];
  const d = L.decide({ runs, mac: macOn('2026-12-24T19:44'), state: st, nowMs: at('2026-12-24T19:45') });
  assert.equal(d.action, 'recover');
  assert.equal(d.whatsapp, false);
  assert.equal(d.title, 'Prices are running again');
  assert.equal(d.body, 'The morning price run finished at 19:21.');
  const after = L.stateAfter('recover', st, at('2026-12-24T19:45'), { push: true });
  assert.equal(L.decide({ runs, mac: macOn('2026-12-24T20:14'), state: after, nowMs: at('2026-12-24T20:15') }).action, 'none');
});

test('no "running again" push when nothing was ever sent that day', () => {
  const runs = [run('2026-12-25T11:28', { main_run: true })];
  assert.equal(L.decide({ runs, mac: macOn('2026-12-25T12:14'), state: { day: '2026-12-25' }, nowMs: NOON_CHECK }).action, 'none');
});

test('a new day starts clean: yesterday\'s alert state is not carried over', () => {
  const old = L.stateAfter('alert', { day: '2026-12-24' }, at('2026-12-24T12:15'), { whatsapp: true, push: true }, 'offline');
  const d = L.decide({ runs: [], mac: null, state: old, nowMs: NOON_CHECK });
  assert.equal(d.action, 'alert');
});

test('state after sending: only marked as alerted when at least one channel got through', () => {
  const base = { day: '2026-12-25' };
  const both = L.stateAfter('alert', base, NOON_CHECK, { whatsapp: true, push: true }, 'offline');
  assert.equal(both.alerted, true);
  assert.equal(both.lastSentMs, NOON_CHECK);
  assert.equal(both.reasonCode, 'offline');
  assert.equal(L.stateAfter('alert', base, NOON_CHECK, { whatsapp: false, push: true }, 'offline').alerted, true);
  assert.equal(L.stateAfter('alert', base, NOON_CHECK, { whatsapp: true, push: false }, 'offline').alerted, true);
  const neither = L.stateAfter('alert', base, NOON_CHECK, { whatsapp: false, push: false }, 'offline');
  assert.notEqual(neither.alerted, true);                                                    // tried again at the next check
  assert.equal(neither.lastFailedMs, NOON_CHECK);
  assert.notEqual(L.stateAfter('recover', { ...both }, NOON_CHECK, { push: false }).recovered, true);
});

test('the texts are plain: no emoji, no shouting', () => {
  const mac = macOn('2026-12-25T12:14', { signedIn: 'needs', needsReason: 'human check', needsSince: stamp('2026-12-25T08:05') });
  const alert = L.decide({ runs: [], mac, state: null, nowMs: NOON_CHECK });
  const remind = L.decide({ runs: [], mac, state: L.stateAfter('alert', { day: '2026-12-25' }, NOON_CHECK, { whatsapp: true, push: true }, 'human_check'), nowMs: at('2026-12-25T16:15') });
  const recover = L.decide({ runs: [run('2026-12-25T17:02', { main_run: true })], mac,
    state: L.stateAfter('alert', { day: '2026-12-25' }, NOON_CHECK, { whatsapp: true, push: true }, 'human_check'), nowMs: at('2026-12-25T17:15') });
  for (const d of [alert, remind, recover]) {
    for (const text of [d.title, d.body, d.issue || '']) {
      assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
      assert.doesNotMatch(text, /\b[A-Z]{4,}\b/);
      assert.ok(text.length < 400);
    }
  }
});

// ---- the real days, replayed (run records and Mac status as read from Firestore on 25 Dec)

const REAL_RUNS = [
  run('2026-12-23T00:02', { urgent: true }), run('2026-12-23T04:01'),
  run('2026-12-23T09:01', { ok: false, failed: true, error: 'RuntimeError' }),
  run('2026-12-23T12:14', { main_run: true }), run('2026-12-23T22:29'),
  run('2026-12-23T23:14', { urgent: true }), run('2026-12-23T23:28'), run('2026-12-23T23:31'),
  run('2026-12-24T19:21', { main_run: true }), run('2026-12-24T19:26'),
  run('2026-12-25T11:28', { main_run: true }),
];
const upTo = (iso) => REAL_RUNS.filter((r) => at(r.ts) <= at(iso));                          // what existed at that moment
const CHECKS = [];
for (let h = 12; h <= 21; h++) { CHECKS.push(`${String(h).padStart(2, '0')}:15`, `${String(h).padStart(2, '0')}:45`); }

function replayDay(day, macAt) {
  let st = null;
  const log = [];
  for (const c of CHECKS) {
    const iso = `${day}T${c}`;
    const d = L.decide({ runs: upTo(iso), mac: macAt(iso), state: st, nowMs: at(iso) });
    st = d.action === 'none' ? d.state : L.stateAfter(d.action, d.state, at(iso), { whatsapp: d.whatsapp, push: d.push }, d.reasonCode);
    if (d.action !== 'none') log.push(`${c} ${d.action}`);
  }
  return log;
}

test('replay 23 Dec: the Mac morning run came at 12:14, before the first check, so nothing is sent', () => {
  assert.deepEqual(replayDay('2026-12-23', (iso) => macOn(iso)), []);
});

test('replay 24 Dec: Mac offline all morning, run at 19:21: alert at 12:15, reminder at 16:15, "running again" at 19:45', () => {
  const log = replayDay('2026-12-24', (iso) => (at(iso) < at('2026-12-24T19:20') ? { heartbeatAt: stamp('2026-12-24T08:00'), signedIn: 'yes', addonSeen: true } : macOn(iso)));
  assert.deepEqual(log, ['12:15 alert', '16:15 remind', '19:45 recover']);
});

test('replay 25 Dec: the morning run at 11:28 is before noon, so nothing is sent', () => {
  assert.deepEqual(replayDay('2026-12-25', (iso) => macOn(iso, { needsSince: stamp('2026-12-24T20:17'), needsReason: 'signed out' })), []);
});

test('replay of a day with no run at all and a signed-out Mac: one alert, then reminders only', () => {
  const log = replayDay('2026-12-26', (iso) => macOn(iso, { signedIn: 'needs', needsSince: stamp('2026-12-25T20:17') }));
  assert.deepEqual(log, ['12:15 alert', '16:15 remind', '20:15 remind']);
});
