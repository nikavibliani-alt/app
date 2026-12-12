'use strict';
/* Elevator code monitor. Runs from cron-job.org (workflow_dispatch), every 10-30 minutes.
 * Reads RTDB /elevator_code, decides with elevator-monitor-logic.js, and on a new problem sends the existing email
 * plus a push (an elevator_alerts doc, sent to the admin phones by the pushOnElevatorAlert function).
 * Env: RESEND_API_KEY, FIREBASE_SERVICE_ACCOUNT (for the push doc).
 * Testing: ELEVATOR_FIXTURE='{"data":{...},"monitor":{...}}' uses fake data, and DRY_RUN=1 sends and writes nothing. */
const { decide, alertTexts, tbilisiTime } = require('./elevator-monitor-logic');

const FIREBASE_BASE = 'https://sleepy-5c962-default-rtdb.europe-west1.firebasedatabase.app';
const ELEVATOR_URL = `${FIREBASE_BASE}/elevator_code.json`;
const MONITOR_URL = `${FIREBASE_BASE}/elevator_monitor.json`;
// The WhatsApp bot's own check: more than 24 h 15 min without a new code is an urgent alert on the owner's phone
// (whatsapp-functions/qrWatch.js). It only asks for the check, nothing is sent with it.
const QR_CHECK_URL = 'https://europe-west1-sleepy-5c962.cloudfunctions.net/whatsappWebhook/qr-check';

const FROM = 'onboarding@resend.dev';
const TO = 'nikavibliani@gmail.com';
const DRY = process.env.DRY_RUN === '1';

// The monitor's own state is private: it asks with the service account. (The code itself is still readable without.)
let signedIn = null;
// the secret is stored base64-encoded (like for the other jobs); plain JSON is accepted too
function serviceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT).trim();
  return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
}
async function authHeaders() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return {};
  if (!signedIn) {
    const admin = require('firebase-admin');
    const credential = admin.credential.cert(serviceAccount());
    signedIn = credential.getAccessToken().then(t => ({ Authorization: `Bearer ${t.access_token}` }));
  }
  return signedIn;
}

async function get(url) {
  const res = await fetch(url, { headers: await authHeaders() });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return res.json();
}

async function patchMonitor(values) {
  if (DRY) { console.log('[dry run] would save', JSON.stringify(values)); return; }
  const res = await fetch(MONITOR_URL, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(values),
  });
  if (!res.ok) throw new Error(`PATCH ${MONITOR_URL} -> ${res.status} ${res.statusText}`);
}

async function sendEmail(subject, html) {
  if (DRY) { console.log('[dry run] would email:', subject); return; }
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { data, error } = await resend.emails.send({ from: FROM, to: TO, subject, html });
  if (error) throw new Error(`Resend error: ${JSON.stringify(error)}`);
  console.log(`Email sent: ${subject} (id: ${data && data.id})`);
}

// One doc per problem; the pushOnElevatorAlert function turns it into a push on every admin phone.
async function queuePush(title, body) {
  if (DRY) { console.log('[dry run] would queue push:', title, '|', body); return; }
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) { console.log('No FIREBASE_SERVICE_ACCOUNT, push skipped'); return; }
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount()) });
  }
  await admin.firestore().collection('elevator_alerts').add({ title, body, createdAt: new Date().toISOString() });
  console.log('Push queued');
}

async function askForQrCheck() {
  if (DRY || process.env.ELEVATOR_FIXTURE) { console.log('[dry run] would ask for the QR check'); return; }
  try {
    const res = await fetch(QR_CHECK_URL, { signal: AbortSignal.timeout(20000) });
    console.log(`QR check asked: ${res.status}`);
  } catch (e) { console.error('QR check not asked:', e.message); }
}

async function main() {
  await askForQrCheck();   // first, so a problem below never stops it
  const now = Date.now();
  let data, monitor;
  if (process.env.ELEVATOR_FIXTURE) {
    const f = JSON.parse(process.env.ELEVATOR_FIXTURE);
    data = f.data; monitor = f.monitor;
  } else {
    data = await get(ELEVATOR_URL);
    monitor = (await get(MONITOR_URL).catch(() => null)) || {};
  }
  const d = decide(data, monitor, now);
  console.log(`Now: ${tbilisiTime(now)} | ${d.reason} | action: ${d.action}`);

  if (d.action === 'alert') {
    const t = alertTexts(d, now);
    // Save the flag first: if the email or push then fails, the next run does not repeat the other one.
    await patchMonitor({ alert_open: true, alert_since: now, last_alert_sent: now, was_stale: true });
    try { await queuePush(t.title, t.body); } catch (e) { console.error('Push failed:', e.message); }
    await sendEmail(t.subject, `
      <h2 style="color:#b91c1c">${t.title}</h2>
      <p>${d.reason}</p>
      <p>Guests arriving now may get an old elevator code.<br>
      Open the Samsung phone and check that the ElevatorSync app is running and the building app is open.
      You can also type the code by hand in the admin Elevator tab; that clears this alert.</p>
      <p style="color:#6b7280">Checked at ${t.now}. You get one message per problem.</p>`);
  } else if (d.action === 'recover') {
    await patchMonitor({ alert_open: false, was_stale: false, recovered_at: now });
    await sendEmail('Elevator code is current again', `
      <h2 style="color:#15803d">Elevator code is current again</h2>
      <p>${d.reason}</p><p>No further action needed.</p>`);
  } else {
    console.log('Nothing to do');
  }
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
