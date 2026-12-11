'use strict';
/**
 * Security and passport alerts go only to the phones the owner has approved. A phone that registers for notifications
 * later gets the day-to-day ones and nothing from here until it is approved in the admin.
 *
 * Approval is tied to the phone's own push address, and kept where no browser can write it (security_devices).
 */
const crypto = require('crypto');

const SUBSCRIPTIONS = 'push_subscriptions';
const APPROVED = 'security_devices';
const SUBJECT = 'https://app.maxelaapartments.com';

const addressKey = subscription => (subscription && subscription.endpoint ? crypto.createHash('sha256').update(String(subscription.endpoint)).digest('hex') : '');

/** deps: { subscriptions() -> [{ id, subscription }], approvedKeys() -> Set, send(subscription, text), drop(id), log }. */
async function sendToApproved(payload, deps) {
  const approved = await deps.approvedKeys();
  const targets = (await deps.subscriptions()).filter(s => approved.has(addressKey(s.subscription)));
  const sent = [];
  const failed = [];
  if (!targets.length) {
    deps.log.error(`security alert NOT delivered, no approved phone: "${payload.title}"`);
    return { sent, failed };
  }
  await Promise.all(targets.map(async t => {
    try {
      await deps.send(t.subscription, JSON.stringify(payload));
      sent.push(t.id);
    } catch (e) {
      failed.push(t.id);
      deps.log.error(`security alert push failed for ${String(t.id).slice(0, 6)}: ${e.statusCode || e.message}`);
      if (e.statusCode === 404 || e.statusCode === 410) await deps.drop(t.id);   // that registration no longer exists
    }
  }));
  deps.log.log(`security alert "${payload.title}" sent to: ${sent.map(id => String(id).slice(0, 6)).join(', ') || 'nobody'}`);
  return { sent, failed };
}

/** Needs the VAPID secrets bound to the function that calls it. */
function liveDeps() {
  const { getFirestore } = require('firebase-admin/firestore');
  const webpush = require('web-push');
  webpush.setVapidDetails(SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  const db = getFirestore();
  return {
    subscriptions: async () => (await db.collection(SUBSCRIPTIONS).get()).docs.map(d => ({ id: d.id, subscription: (d.data() || {}).subscription })),
    approvedKeys: async () => new Set((await db.collection(APPROVED).get()).docs.map(d => d.id)),
    send: (subscription, text) => webpush.sendNotification(subscription, text),
    drop: id => db.collection(SUBSCRIPTIONS).doc(id).delete(),
    log: console,
  };
}

const sendSecurityPush = payload => sendToApproved(payload, liveDeps());

module.exports = { sendSecurityPush, sendToApproved, addressKey, SUBSCRIPTIONS, APPROVED };
