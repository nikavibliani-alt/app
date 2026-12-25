'use strict';
// Sending for the noon alert: the owner's WhatsApp (the approved "owner_alert" template) and the push to the admin phones.
//
// This is a small copy of what whatsapp-functions does (ownerAlert.js, ownerPush.js, sendWhatsAppChecked in index.js), kept here on
// purpose: this function is its own codebase, so deploying it never redeploys the live bot. If the owner alert template or the push
// format ever changes there, change it here too.
//
// Pure apart from the injected `send`, `fetchFn` and `loadSubscriptions`. Nothing here throws; the logs carry no phone numbers.

const TEMPLATE = 'owner_alert';
// "English" in WhatsApp Manager is "en"; fall back to "en_US" if Meta says the template does not exist in that language (error 132001).
const LANGUAGES = ['en', 'en_US'];
const GUEST_LABEL = 'Pricing';
const MAX_ISSUE = 500;

/** Template parameters may not contain newlines, tabs or 4+ spaces in a row, nor be empty. */
function cleanParam(value, max, fallback) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!text) return fallback;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Meta's answer as { ok, id } or { ok: false, code, reason }. */
function interpretMetaResponse(data) {
  const id = data?.messages?.[0]?.id;
  if (id) return { ok: true, id };
  const err = data?.error;
  if (err) {
    const detail = err.error_data?.details ? ` (${err.error_data.details})` : '';
    return { ok: false, code: err.code ?? 'unknown', reason: `Meta error ${err.code ?? '?'}: ${err.message || 'unknown'}${detail}`.slice(0, 300) };
  }
  return { ok: false, code: 'no_message_id', reason: 'Meta returned no message id' };
}

/** Sends one WhatsApp payload and checks Meta's answer. Never throws. */
async function sendWhatsApp(payload, { token, phoneId, fetchFn = fetch }) {
  try {
    const res = await fetchFn(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return interpretMetaResponse(await res.json());
  } catch (err) {
    return { ok: false, code: 'network', reason: `could not reach Meta: ${err.message || err}` };
  }
}

const templatePayload = (to, params, language) => ({
  messaging_product: 'whatsapp',
  to,
  type: 'template',
  template: {
    name: TEMPLATE,
    language: { code: language },
    components: [{ type: 'body', parameters: [{ type: 'text', text: params.guest }, { type: 'text', text: params.issue }] }],
  },
});

/** The template's own wording, for the plain-text fallback. */
const alertText = (params) => `New alert from your Maxela bot. Guest: ${params.guest}. Issue: ${params.issue}. Please check the WhatsApp chat.`;

/**
 * One owner alert: the template first (the other language on "template not found"), else plain text.
 * `send(payload)` resolves to { ok, id } or { ok: false, code, reason }. Returns { ok, via, id }. Never throws.
 */
async function sendOwnerAlert({ to, issue, send, log = console }) {
  const params = { guest: GUEST_LABEL, issue: cleanParam(issue, MAX_ISSUE, 'No good price run today.') };
  let lastReason = '';
  for (const language of LANGUAGES) {
    const r = await send(templatePayload(to, params, language)).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
    if (r.ok) return { ok: true, via: 'template', id: r.id, language };
    lastReason = r.reason;
    log.error(`price alert: template "${TEMPLATE}" (${language}) failed: ${r.reason}`);
    if (r.code !== 132001) break;
  }
  const t = await send({ messaging_product: 'whatsapp', to, type: 'text', text: { body: alertText(params) } })
    .catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  if (t.ok) return { ok: true, via: 'text', id: t.id };
  log.error(`price alert: plain text failed too (${t.reason})`);
  return { ok: false, via: null, reason: `${lastReason} / ${t.reason}` };
}

/** Only the owner's own phone (globals/config urgentPushDevice) when it is set and subscribed, else every device. */
function urgentDevices(subs, deviceId, log = console) {
  if (!deviceId) return subs;
  const own = subs.filter((s) => s.id === deviceId && s.subscription);
  if (own.length) return own;
  log.error('price alert push: the phone set for urgent alerts is not subscribed, sending to every device');
  return subs;
}

/**
 * Push to the admin devices. loadSubscriptions() -> [{ id, subscription }]; send(subscription, payload) resolves or throws
 * (web-push errors carry statusCode). Returns { ok, sent, failed, devices }. Never throws.
 */
async function sendPush({ payload, loadSubscriptions, send, log = console }) {
  let subs;
  try {
    subs = (await loadSubscriptions()).filter((s) => s && s.subscription);
  } catch (err) {
    log.error(`price alert push FAILED: could not read push_subscriptions (${err?.message || err})`);
    return { ok: false, sent: 0, failed: 0, devices: 0 };
  }
  if (!subs.length) {
    log.error('price alert push FAILED: no subscribed devices (turn on notifications in the admin app)');
    return { ok: false, sent: 0, failed: 0, devices: 0 };
  }
  const results = await Promise.allSettled(subs.map((s) => Promise.resolve().then(() => send(s.subscription, payload))));
  let sent = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { sent += 1; return; }
    const code = r.reason?.statusCode;
    const why = code === 404 || code === 410 ? `subscription expired (${code})` : `${code || ''} ${r.reason?.message || r.reason}`.trim();
    log.error(`price alert push FAILED for device ${String(subs[i].id || '?').slice(0, 8)}…: ${why}`);
  });
  if (sent) log.log(`price alert push sent to ${sent} of ${subs.length} device(s)`);
  return { ok: sent > 0, sent, failed: subs.length - sent, devices: subs.length };
}

module.exports = { GUEST_LABEL, cleanParam, interpretMetaResponse, sendWhatsApp, sendOwnerAlert, urgentDevices, sendPush };
