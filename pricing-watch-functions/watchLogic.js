'use strict';
// "No pricing run by noon": the decision, in plain functions (no Firestore, no sending), so every case is testable.
//
// The question is the same one the price watchdog asks: is there a GOOD MORNING RUN today (the first run after 09:00, not
// failed)? Runs from GitHub and runs from the Mac helper are the same records in pricing_calm_runs, so both count.
// When there is none at noon, the message says why the Mac did not run, from what the helper writes in mac_runner/status.

const MAIN_BY_HOUR = 12;                       // a good morning run is due by 12:00
const LAST_CHECK_HOUR = 21;                    // checks run at :15 and :45 from 12:15 to 21:45 (nothing at night)
const OFFLINE_AFTER_MS = 2 * 60 * 1000;        // the helper reports every 30 seconds; the admin page also says offline after 2 minutes
const REMIND_EVERY_MS = 4 * 60 * 60 * 1000;
const REMIND_SLACK_MS = 2 * 60 * 1000;         // the scheduler may start a few seconds early
const MAX_REMINDERS = 3;
const ADMIN_URL = '/checkin-admin?tab=minihotel';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** { day: 'YYYY-MM-DD', hour, minute } on the Tbilisi clock. */
function tbilisiParts(nowMs) {
  const p = Object.fromEntries(CLOCK.formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}

/** Milliseconds from a Firestore time, a Date or a date text; 0 when there is none. */
function ms(t) {
  if (!t) return 0;
  if (typeof t.toMillis === 'function') return t.toMillis();
  if (t instanceof Date) return t.getTime();
  return new Date(t).getTime() || 0;
}

/** "11:28" when it is on the same Tbilisi day as `nowMs`, else "24 Dec 20:17". */
function when(timeMs, nowMs) {
  const t = tbilisiParts(timeMs);
  const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
  if (t.day === tbilisiParts(nowMs).day) return hhmm;
  return `${Number(t.day.slice(8, 10))} ${MONTHS[Number(t.day.slice(5, 7)) - 1]} ${hhmm}`;
}

/** The same for a run record's ts text ("2026-12-24T19:26:33", already Tbilisi time). */
function runWhen(ts, today) {
  const day = String(ts).slice(0, 10);
  const hhmm = String(ts).slice(11, 16);
  return day === today ? hhmm : `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${hhmm}`;
}

const isGoodRun = (r) => !!r && r.ok !== false && !r.failed;
/** A good morning run: the first run after 09:00 (main_run), and it did not fail. */
const isGoodMain = (r) => !!r && !!r.main_run && isGoodRun(r);

/** "04:01" or "24 Dec 19:26": the newest good run of any kind (today first, else the newest before), '' when none is in `runs`. */
function lastGoodText(runs, today) {
  const good = (runs || []).filter(isGoodRun).sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return good.length ? runWhen(good[0].ts, today) : '';
}

/**
 * Why did the Mac not run? { code, text } from mac_runner/status, in the words the admin page uses.
 * needsSince is only used while the helper says it needs a sign-in: the helper leaves it set after a sign-in.
 */
function macReason(mac, nowMs) {
  if (!mac) return { code: 'no_status', text: 'There is no sign of the Mac helper.' };
  const beat = ms(mac.heartbeatAt);
  if (!beat) return { code: 'no_heartbeat', text: 'The Mac helper has not reported yet.' };
  if (nowMs - beat > OFFLINE_AFTER_MS) return { code: 'offline', text: `The Mac is offline (last seen ${when(beat, nowMs)}).` };
  if (mac.running === true) return { code: 'running', text: 'The Mac is running a job now.' };
  const signed = mac.addonSeen === false ? 'nochrome' : mac.signedIn;
  const since = mac.needsSince && ms(mac.needsSince) ? ` since ${when(ms(mac.needsSince), nowMs)}` : '';
  if (signed === 'needs') {
    return mac.needsReason === 'human check'
      ? { code: 'human_check', text: `The Mac is on, but MiniHotel shows the human check${since}.` }
      : { code: 'signed_out', text: `The Mac is on, but MiniHotel is signed out${since}.` };
  }
  if (signed === 'notab') return { code: 'no_tab', text: 'The Mac is on, but MiniHotel is not open in Chrome.' };
  if (signed === 'nochrome') return { code: 'no_chrome', text: 'The Mac is on, but Chrome is not answering or the MiniHotel add-on is off.' };
  if (signed === 'unreachable') return { code: 'unreachable', text: 'The Mac is on, but MiniHotel could not be reached.' };
  if (signed !== 'yes') return { code: 'signin_unknown', text: 'The Mac is on, but its MiniHotel sign-in is not known yet.' };
  const last = mac.lastPrices && ms(mac.lastPrices.at);
  return {
    code: 'signed_in_no_run',
    text: last
      ? `The Mac is on and signed in, but no morning price run was saved. Its last price run was ${when(last, nowMs)}${mac.lastPrices.ok === false ? ' and it failed' : ''}.`
      : 'The Mac is on and signed in, but it has not recorded a price run.',
  };
}

/**
 * What to do at this check. Pure. Returns { action: 'none' | 'alert' | 'remind' | 'recover', state, ... }:
 *   alert    first time today: WhatsApp and push (issue, title, body, url)
 *   remind   about 4 hours after the last message, push only, at most 3 a day
 *   recover  the morning run came after an alert: one push, "running again"
 * `state` is the day's memory (pricing_run_watch/state); a new day starts clean. `runs` are the newest run records, any day.
 */
function decide({ runs, mac, state, nowMs }) {
  const t = tbilisiParts(nowMs);
  const st = state && state.day === t.day ? { ...state } : { day: t.day };
  if (t.hour < MAIN_BY_HOUR || t.hour > LAST_CHECK_HOUR) return { action: 'none', state: st };

  const today = (runs || []).filter((r) => r && r.day === t.day);
  const good = today.filter(isGoodMain).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  if (good.length) {
    if (st.alerted && !st.recovered) {
      return { action: 'recover', state: st, whatsapp: false, push: true, title: 'Prices are running again',
        body: `The morning price run finished at ${runWhen(good[0].ts, t.day)}.`, url: ADMIN_URL, tag: 'pricing-run-watch' };
    }
    return { action: 'none', state: st };
  }

  const reason = macReason(mac, nowMs);
  if (reason.code === 'running' && !st.deferred && !st.alerted) return { action: 'none', state: { ...st, deferred: true } };

  const last = lastGoodText(runs, t.day);
  const lastLine = last ? `Last good run: ${last}.` : 'No good run found.';
  const message = { reasonCode: reason.code, url: ADMIN_URL, tag: 'pricing-run-watch', body: `${reason.text} ${lastLine}` };

  if (!st.alerted) {
    return { action: 'alert', state: st, whatsapp: true, push: true, title: 'Prices not checked this morning',
      issue: `No good price run today by ${MAIN_BY_HOUR}:00. ${reason.text} ${lastLine}`, ...message };
  }
  if ((st.reminders || 0) < MAX_REMINDERS && nowMs - (st.lastSentMs || 0) >= REMIND_EVERY_MS - REMIND_SLACK_MS) {
    return { action: 'remind', state: st, whatsapp: false, push: true, title: 'Prices still not checked', ...message };
  }
  return { action: 'none', state: st };
}

/** The day's memory after a send. `delivered` = { whatsapp, push } (what actually got through). Not marked when nothing did, so the next check tries again. */
function stateAfter(action, st, nowMs, delivered, reasonCode) {
  const d = delivered || {};
  if (action === 'alert') {
    if (!d.whatsapp && !d.push) return { ...st, lastFailedMs: nowMs };
    return { ...st, alerted: true, alertedAtMs: nowMs, lastSentMs: nowMs, reminders: 0, reasonCode: reasonCode || null, whatsapp: !!d.whatsapp, push: !!d.push };
  }
  if (action === 'remind') return d.push ? { ...st, lastSentMs: nowMs, reminders: (st.reminders || 0) + 1 } : { ...st, lastFailedMs: nowMs };
  if (action === 'recover') return d.push ? { ...st, recovered: true, recoveredAtMs: nowMs } : { ...st, lastFailedMs: nowMs };
  return st;
}

module.exports = {
  MAIN_BY_HOUR, LAST_CHECK_HOUR, OFFLINE_AFTER_MS, REMIND_EVERY_MS, MAX_REMINDERS, ADMIN_URL,
  tbilisiParts, ms, when, runWhen, isGoodRun, isGoodMain, lastGoodText, macReason, decide, stateAfter,
};
