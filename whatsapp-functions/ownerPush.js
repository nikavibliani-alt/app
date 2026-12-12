'use strict';

// Push notifications to the owner's phone for every escalation, as a second
// channel next to the WhatsApp owner_alert template (which Meta sometimes
// declines to deliver, error 131049). Same Web Push system as the Hotel
// Collect alert: the admin app's devices in push_subscriptions, the VAPID keys
// and the payload shape sw.js shows ({ title, body, url, tag }).
//
// Kinds: 'lockout' ([URGENT:LOCKOUT]), 'qr' (a guest cannot get in and the QR
// code has not been updated), 'issue' ([URGENT:ISSUE]), 'waiting'
// ([URGENT:WAITING], a guest waiting for someone to come), 'angry'
// ([URGENT:ANGRY]), 'bot_error' (Claude or Meta failure, empty reply),
// 'escalation' (normal [ESCALATE], other-property guests).
//
// Pure apart from the injected loaders/senders. Never throws: a push failure
// is logged and never stops the bot or the WhatsApp alert.

const console = require('./logSafe'); // masks phones
const { ownerAlertGuest, placeLabel, cleanParam } = require('./ownerAlert');

const PUSH_KINDS = ['lockout', 'qr', 'issue', 'waiting', 'angry', 'bot_error', 'escalation'];
const MAX_SNIPPET = 100;
const ADMIN_URL = '/checkin-admin';

/**
 * { title, body, url, tag } for one alert, e.g.
 * title "URGENT: Shartava 6-2 locked out", body "Anna Petrova: The lock is not opening…".
 * 'escalation' has the WhatsApp alert's label as its title:
 * title "Anna Petrova / Shartava 6-2", body "Guest needs help: Can we check out at 3pm?".
 */
function urgentPushPayload({ kind, guestName, roomCode, guestText, reason, phone, ack }) {
  const place = placeLabel(roomCode);
  const name = cleanParam(guestName, 40, 'Guest');
  const said = cleanParam(guestText, MAX_SNIPPET, '');
  const titles = {
    lockout: `URGENT: ${place} locked out`,
    qr: `URGENT: ${place} QR code not working`,
    issue: `URGENT: ${place} flooding or security issue`,
    waiting: `URGENT: ${place} guest is waiting for someone`,
    angry: `URGENT: ${place} angry guest`,
    bot_error: `Bot could not reply: ${place}`,
    escalation: ownerAlertGuest(guestName, roomCode),
  };
  const guestLine = said ? `${name}: ${said}` : name;
  const shortReason = cleanParam(reason, 80, kind === 'escalation' ? 'Guest needs help' : 'unknown error');
  let body = guestLine;
  if (kind === 'escalation') body = said ? `${shortReason}: ${said}` : shortReason;
  else if (kind === 'bot_error' && reason) body = `${shortReason}. ${guestLine}`;
  return {
    title: titles[kind] || `URGENT: ${place}`,
    body,
    url: ADMIN_URL,
    tag: `wa-${kind}-${String(phone || '').replace(/\D/g, '').slice(-6) || 'guest'}`,
    // Urgent alerts: the address sw.js calls when the alert is opened, so the repeats stop.
    ...(ack ? { ack } : {}),
  };
}

/**
 * The devices of an urgent alert: only the owner's own phone (globals/config
 * urgentPushDevice, its push_subscriptions id), or every device when it is not
 * set or no longer subscribed, so an emergency always rings somewhere.
 */
function urgentDevices(subs, deviceId, log = console) {
  if (!deviceId) return subs;
  const own = subs.filter((s) => s.id === deviceId && s.subscription);
  if (own.length) return own;
  log.error('owner push: the phone set for urgent alerts is not subscribed, sending to every device');
  return subs;
}

/**
 * Sends `payload` to every subscribed admin device.
 * loadSubscriptions() -> [{ id, subscription }]; send(subscription, payload) -> resolves or throws
 * (web-push errors carry statusCode). Returns { ok, sent, failed, devices }. Never throws.
 */
async function sendOwnerPush({ payload, loadSubscriptions, send, log = console }) {
  let subs;
  try {
    subs = (await loadSubscriptions()).filter((s) => s && s.subscription);
  } catch (err) {
    log.error(`owner push FAILED: could not read push_subscriptions (${err?.message || err}) — "${console.withoutGuestName(payload.title)}"`);
    return { ok: false, sent: 0, failed: 0, devices: 0 };
  }
  if (!subs.length) {
    log.error(`owner push FAILED: no subscribed devices (turn on notifications in the admin app) — "${console.withoutGuestName(payload.title)}"`);
    return { ok: false, sent: 0, failed: 0, devices: 0 };
  }
  const results = await Promise.allSettled(subs.map((s) => Promise.resolve().then(() => send(s.subscription, payload))));
  let sent = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { sent += 1; return; }
    const code = r.reason?.statusCode;
    const why = code === 404 || code === 410
      ? `subscription expired (${code}), turn notifications on again in the admin app`
      : `${code || ''} ${r.reason?.message || r.reason}`.trim();
    log.error(`owner push FAILED for device ${String(subs[i].id || '?').slice(0, 8)}…: ${why} — "${console.withoutGuestName(payload.title)}"`);
  });
  if (sent) log.log(`owner push sent to ${sent} of ${subs.length} device(s): "${console.withoutGuestName(payload.title)}"`);
  return { ok: sent > 0, sent, failed: subs.length - sent, devices: subs.length };
}

module.exports = { PUSH_KINDS, urgentDevices, urgentPushPayload, sendOwnerPush };
