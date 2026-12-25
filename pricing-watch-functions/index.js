'use strict';
// "No pricing run by noon": one small function in its own codebase ("pricingwatch"), so deploying it never touches the WhatsApp bot.
//   firebase deploy --only functions:pricingwatch --project sleepy-5c962
// It reads the run records and the Mac helper's status and sends the owner a WhatsApp and a push when there is no good morning run by
// 12:00, saying why the Mac did not run. The decision lives in watchLogic.js, the sending in senders.js, one check in watchRun.js.

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { runWatch } = require('./watchRun');
const { sendWhatsApp, sendOwnerAlert, urgentDevices, sendPush } = require('./senders');

initializeApp();

// The contact web-push puts in its signed header: the site address, not a person's email.
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'https://sleepy-5c962.web.app';
const PUSH_TIMEOUT_MS = 10000;
let vapidSet = false;

// At :15 and :45 from 12:15 to 21:45, Tbilisi time. Nothing runs at night, so nothing can wake the owner.
exports.pricingRunWatch = onSchedule(
  {
    schedule: '15,45 12-21 * * *',
    timeZone: 'Asia/Tbilisi',
    region: 'europe-west1',
    maxInstances: 1,
    timeoutSeconds: 60,
    memory: '256MiB',
    secrets: ['META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'],
  },
  async () => {
    const db = getFirestore();
    await runWatch({
      db,
      nowMs: Date.now(),
      sendWhatsApp: ({ to, issue }) => sendOwnerAlert({
        to,
        issue,
        send: (payload) => sendWhatsApp(payload, { token: process.env.META_ACCESS_TOKEN, phoneId: process.env.META_PHONE_NUMBER_ID }),
      }),
      sendPush: ({ payload, deviceId }) => sendPush({
        payload,
        loadSubscriptions: async () => urgentDevices(
          (await db.collection('push_subscriptions').get()).docs.map((d) => ({ id: d.id, subscription: d.data().subscription })),
          deviceId,
        ),
        send: (subscription, p) => {
          // eslint-disable-next-line global-require
          const webpush = require('web-push');
          if (!vapidSet) {
            webpush.setVapidDetails(VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
            vapidSet = true;
          }
          return webpush.sendNotification(subscription, JSON.stringify(p), { timeout: PUSH_TIMEOUT_MS, TTL: 3600, urgency: 'high' });
        },
      }),
    });
  },
);
