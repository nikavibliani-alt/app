const console = require('./logSafe'); // masks phones
const { onRequest } = require('firebase-functions/v2/https');
const { isRoomReadyDateToday, isRoomReadyExcluded, isBeforeRoomReadyCutoff } = require('./roomReadyDate');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineString } = require('firebase-functions/params');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const crypto = require('node:crypto');
const {
  isShortAcknowledgement,
  isWaitingNudge,
  isWaitingFollowUpAfterEscalation,
  shouldStaySilentFromHistory,
  findMostRecentOwnerMessage,
  isNonTextPlaceholderOnly,
  ownerMuteCutoffMs,
  ownerMuteDecision,
  preSendDecision,
  isConversationStale,
} = require('./ownerSilence');
const {
  SUMMARY_SYSTEM_PROMPT,
  runPostCheckoutSummary,
  createFirestoreSummaryStore,
} = require('./summarizer');
const { loadCurrentStayHistory, prepareClaudeHistory, stripTimeLabels } = require('./stayContext');
const { findCurrentGuestForm, bookingsFrom, roomReservations, stayChain } = require('./guestLookup');
const { backToBackLines, checkinDayLines, isReturningGuest, otherPropertyForRoom, propertyForRoom, returningGuestLines, stayLabel, stayLengthLines, stayTiming, stayTimingContextLines } = require('./stayRules');
const { describeInbound } = require('./inboundContent');
const { downloadMetaMedia, photosToAttach, attachPhotos } = require('./metaMedia');
const { validMetaSignature } = require('./webhookSignature');
const { checkIdPhoto, forgetPhoto, namesIdDocument, askForUpload, CONTEXT_LINE: ID_CONTEXT_LINE } = require('./idPhoto');
const { sendOwnerAlert, ownerAlertGuest, placeLabel, cleanParam, ownerStatusIds, guestFailedStatusLines, ownerAlertStatusLines, alertDocId, ALERTS_COLLECTION } = require('./ownerAlert');
const { urgentPushPayload, urgentDevices, sendOwnerPush } = require('./ownerPush');
const { signInAlert } = require('./macRunnerAlert');
const { mediaFor, checkMediaLink, capMediaResend } = require('./videos');
const { SEED: KB_SEED, renderSystemPrompt, loadKnowledgeBase, unitFactLines, loadUnitWifi, propertyIdForRoom } = require('./knowledge/knowledgeBase');
const { lookupBooking, bookingLookupLines, guestTextsFrom } = require('./bookingLookup');
const { languageHintLines } = require('./languageHint');
const { loadLiveStay, liveContextLines, checkinOpenWithLiveData } = require('./liveData');
const { CONFIG_DEFAULTS, tbilisiHour, resolveEffectiveMode, buildModeContext, timingSettings, replyDelaySeconds } = require('./botModes');
const { callClaudeWithRetry, callClaudeWithTools, describeClaudeError, buildCachedSystem, formatUsage } = require('./claudeClient');
const { CHECK_AVAILABILITY_TOOL, loadAvailabilityData, runAvailabilityTool, availabilityEndpoint, enforceQuoteReply, onlyDatesQuestion } = require('./availability');
const { CHECK_EXTENSION_TOOL, runExtensionTool, extensionPush, enforceExtensionReply, sentExtensionReply, nameAskedIn, oneNightFallbackText } = require('./extension');
const { COLLECTION: EXTENSIONS_COLLECTION, extendMode, isOfferText } = require('./stayExtension');
const { recordOffer, handleAgreement, loadFacts, loadBooking } = require('./stayExtensionBot');
const { createMiniHotel } = require('./minihotel');
const { COLLECTION: CASH_COLLECTION, OPEN_STATUSES: OPEN_CASH, newRecord, cancelPatch, runCash } = require('./cashRecords');
const { runExtensions, ACTIVE: ACTIVE_EXTENSIONS } = require('./stayExtensionRunner');
const { guardReply, replyLanguageProblem, languageRetryNote, guestLanguage } = require('./replyGuards');
const { HANDLING_CONTEXT_LINE, DEAL_CONTEXT_LINE, DEAL_LOOKBACK_DAYS, handlingGuard, ownerDealIn, dealGuard, quietPlan, leftToHost, leftToHostLines, heldNudgeAction } = require('./ownerHandling');
const { parseAiReply, interpretMetaResponse, shouldNotifyNow, deliverReply, planWithLeakRetry, LEAK_RETRY_NOTE, dropVoiceReplyWhenTextSent } = require('./replyDelivery');
const { WAITS_COLLECTION, REPEAT_KINDS, openWait, recentEmergency, awaitsDoorAnswer, needsQrCheck, SAID_WINDOW_MS, waitContextLines, applyWait, quietWait, newRepeat, repeatEveryMs, repeatDecision, repeatPayload } = require('./urgentWait');
const { RTDB_URL, QR_REPEAT, QR_WAIT_ID, readQrState, qrAlert, staleKey, dueSoonSeconds } = require('./qrWatch');
const { decisionRecorder, decisionForDelivery, promptHash, stayMoment, tagsFromPlan } = require('./botDecisions');

if (!getApps().length) initializeApp();

// ---- Cloud Tasks config (see README.md "Cloud Tasks setup" for the one-time GCP steps) ----
const TASKS_LOCATION = 'europe-west1';
const TASKS_QUEUE    = 'whatsapp-bot-debounce';
// Set at deploy time (firebase deploy will prompt for these params, or set via
// `firebase functions:secrets:set` / .env.whatsapp). Both are plain (non-secret)
// deploy-time params — see firebase-functions/params.
const WHATSAPP_BOT_WORKER_URL   = defineString('WHATSAPP_BOT_WORKER_URL', { default: '' });
const WHATSAPP_TASKS_INVOKER_SA = defineString('WHATSAPP_TASKS_INVOKER_SA', { default: '' });

// Do NOT require/construct CloudTasksClient at module load — its ADC/network
// discovery can hang Firebase CLI's "Loading and analyzing source code" step
// past the 10s timeout ("Cannot determine backend specification"). Lazily
// require and construct it only when actually enqueueing a task.
let tasksClient = null;
function getTasksClient() {
  if (!tasksClient) {
    // eslint-disable-next-line global-require
    const { CloudTasksClient } = require('@google-cloud/tasks');
    tasksClient = new CloudTasksClient();
  }
  return tasksClient;
}

// The system prompt is the RULES template (knowledge/promptTemplate.js) with
// every fact filled from the shared knowledge base (knowledge/seed.js, and
// Firestore kb_* docs once they exist). With the seed it is identical to the
// prompt that used to be written out here.
const SYSTEM_PROMPT = renderSystemPrompt(KB_SEED);

/** Strip spaces/dashes/parens/+ so Meta and form phones compare as digits-only. */
function normalizePhone(phone) {
  return String(phone || '').replace(/[\s\-().]/g, '').replace(/^\+/, '').replace(/\D/g, '');
}

/** matchedReservationId may be "999000001_001" — base reservation number is before first _. */
function baseReservationNumber(matchedReservationId) {
  const raw = String(matchedReservationId || '').trim();
  if (!raw) return '';
  return raw.split('_')[0];
}

function guestFirstName(fullName) {
  const name = String(fullName || '').trim();
  if (!name) return 'Guest';
  return name.split(/\s+/)[0];
}

async function alreadySentRoomReady(db, reservationNumber) {
  if (!reservationNumber) return false;
  const docs = await db.collection('whatsapp_messages')
    .where('reservationNumber', '==', String(reservationNumber))
    .where('job', '==', 'room_ready')
    .where('status', '==', 'sent')
    .limit(1)
    .get();
  return !docs.empty;
}

async function writeRoomReadyRecord(db, { reservationNumber, guestName, phone, status, metaMessageId = '' }) {
  await db.collection('whatsapp_messages').add({
    reservationNumber: String(reservationNumber || ''),
    guestName: guestName || '',
    phone: phone || '',
    job: 'room_ready',
    status,
    metaMessageId,
    createdAt: FieldValue.serverTimestamp(),
  });
}

/** Reply text, or '' on failure (used by the summarizer; the worker uses callClaudeWithRetry directly). */
async function callClaude({ system, messages, maxTokens = 500 }) {
  const result = await callClaudeWithRetry({ apiKey: process.env.ANTHROPIC_API_KEY, system, messages, maxTokens });
  return result.ok ? result.text : '';
}

async function sendWhatsAppMessage(payload) {
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${process.env.META_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.META_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );
  return res.json();
}

/** Sends and checks Meta's response: { ok, id } or { ok: false, code, reason }. Never throws. */
async function sendWhatsAppChecked(payload) {
  try {
    return interpretMetaResponse(await sendWhatsAppMessage(payload));
  } catch (err) {
    return { ok: false, code: 'network', reason: `could not reach Meta: ${err.message || err}` };
  }
}

function toJsDate(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Bot config / mode resolution ------------------------------------------

async function getGlobalsConfig(db) {
  try {
    const snap = await db.collection('globals').doc('config').get();
    return snap.exists ? { ...CONFIG_DEFAULTS, ...snap.data() } : { ...CONFIG_DEFAULTS };
  } catch (err) {
    console.error('getGlobalsConfig failed:', err);
    return { ...CONFIG_DEFAULTS };
  }
}

async function writeAlert(db, { reason, phone, guestName = '', room = '', message = '', mode = '', urgency = false, errorType, errorMessage }) {
  try {
    await db.collection('whatsapp_alerts').add({
      reason,
      phone: phone || '',
      guestName,
      room,
      message,
      mode,
      urgency: !!urgency,
      // bot_error alerts only: what failed (e.g. credit, overloaded, meta_send_failed)
      ...(errorType ? { errorType, errorMessage: String(errorMessage || '').slice(0, 300) } : {}),
      resolved: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error('writeAlert failed:', err);
  }
}

/**
 * Owner alert via the approved "owner_alert" template ({{1}} guest, {{2}}
 * issue), delivered even outside the 24-hour window; falls back to the same
 * content as free-form text if the template send fails (see ownerAlert.js).
 * Each sent alert's message id is recorded in whatsapp_owner_alerts so Meta's
 * later delivery reports for it are logged as "owner alert" by the webhook.
 * Best-effort: never throws.
 */
async function notifyOwner(ownerPhone, { guest, issue }) {
  const to = normalizePhone(ownerPhone);
  if (!to) return;
  const r = await sendOwnerAlert({ to, guest, issue, send: sendWhatsAppChecked });
  if (!r.ok || !r.id) return;
  try {
    await getFirestore().collection(ALERTS_COLLECTION).doc(alertDocId(r.id)).set({
      via: r.via,
      language: r.language || null,
      sentAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.warn('notifyOwner: could not record the alert id:', err.message || err);
  }
}

/**
 * Web Push to the admin app's devices (push_subscriptions, VAPID keys), the
 * same system as the Hotel Collect alert. Every escalation, urgent alert and
 * bot error (ownerPush.js). Never throws; failures are logged as "owner push
 * FAILED". The worker waits for this before it finishes the batch, so a stuck
 * device is cut off: a worker timeout would retry and answer the guest twice.
 * `urgent`: only the owner's own phone (globals/config urgentPushDevice).
 */
const PUSH_TIMEOUT_MS = 10000;
let vapidSet = false;
async function pushToAdminDevices(payload, options = {}, { urgent = false } = {}) {
  try {
    const own = urgent ? (await getGlobalsConfig(getFirestore())).urgentPushDevice : null;
    return await sendOwnerPush({
      payload,
      loadSubscriptions: async () => urgentDevices((await getFirestore().collection('push_subscriptions').get())
        .docs.map((d) => ({ id: d.id, subscription: d.data().subscription })), own),
      send: (subscription, p) => {
        // eslint-disable-next-line global-require
        const webpush = require('web-push');
        if (!vapidSet) {
          webpush.setVapidDetails('mailto:nikavibliani@gmail.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
          vapidSet = true;
        }
        return webpush.sendNotification(subscription, JSON.stringify(p), { timeout: PUSH_TIMEOUT_MS, ...options });
      },
    });
  } catch (err) {
    console.error('owner push FAILED:', err.message || err);
    return { ok: false };
  }
}

// Where sw.js reports that an urgent alert was opened (a path of whatsappWebhook, see below).
const ALERT_SEEN_URL = 'https://europe-west1-sleepy-5c962.cloudfunctions.net/whatsappWebhook/alert-seen';

/**
 * An urgent alert's push: at once, and again every 10 minutes until it is
 * opened or the owner writes in the chat, for one hour at most (urgentWait.js).
 * Push only, never another WhatsApp message. The series is kept in
 * whatsapp_urgent_waits/{docId}.repeat (docId: the guest's phone, or
 * QR_WAIT_ID); a newer alert replaces it. `series`: other numbers than the
 * normal 10 minutes and one hour (QR_REPEAT).
 */
async function pushRepeating(docId, payloadWithoutAck, series = {}) {
  const db = getFirestore();
  const id = crypto.randomUUID();
  const ackToken = crypto.randomBytes(24).toString('hex');
  const payload = { ...payloadWithoutAck, ack: `${ALERT_SEEN_URL}?t=${ackToken}` };
  try {
    const repeat = newRepeat({ id, ackToken, payload, nowMs: Date.now(), ...series });
    await db.collection(WAITS_COLLECTION).doc(docId).set({ repeat }, { mergeFields: ['repeat'] });
    await enqueueWorkerTask({ urgentRepeat: { phone: docId, id, n: 1 } }, repeatEveryMs(repeat) / 1000);
  } catch (err) {
    console.error('urgent push: could not start the repeats, sending it once:', err.message || err);
  }
  return pushToAdminDevices(payload, { urgency: 'high' }, { urgent: true });
}

/** The push of an update to a waiting guest: once, no new hour of repeats; opening it stops the ones still running. */
async function pushReminder(fields) {
  let ack = null;
  try {
    ack = (await getFirestore().collection(WAITS_COLLECTION).doc(fields.phone).get()).data()?.repeat?.payload?.ack || null;
  } catch (err) {
    console.warn('urgent push: repeat state not read:', err.message || err);
  }
  return pushToAdminDevices(urgentPushPayload({ ...fields, ack }), { urgency: 'high' }, { urgent: true });
}

/** When the QR / elevator code was last updated, from the two stores the check-in page uses (qrWatch.js). Read only, never the code. */
const readQr = () => readQrState({
  readFirestore: async () => (await getFirestore().collection('globals').where('__name__', '==', getFirestore().doc('globals/elevator_code')).select('updatedAt').get()).docs[0]?.get('updatedAt'),
  readRtdb: async () => {
    // eslint-disable-next-line global-require
    const { getDatabaseWithUrl } = require('firebase-admin/database');
    return (await getDatabaseWithUrl(RTDB_URL).ref('elevator_code/updatedAt').get()).val();
  },
});

/** The QR code is more than 24 h 31 min old: one urgent alert per stale period (WhatsApp and repeated push). */
async function alertStaleQr() {
  const db = getFirestore();
  const qr = await readQr();
  if (!qr.stale) return console.log('qr watch: the code is current');
  if (!(await claimOncePerStay(db, staleKey(qr.updatedAtMs)))) return console.log('qr watch: still not updated, the owner was already alerted');
  const { whatsapp, push } = qrAlert(qr);
  const { ownerPhone } = await getGlobalsConfig(db);
  await Promise.all([ownerPhone ? notifyOwner(ownerPhone, whatsapp) : null, pushRepeating(QR_WAIT_ID, push, QR_REPEAT)]);
  return console.log('qr watch: the code is not updated, owner alerted');
}

/**
 * A guest has the QR problem now: that guest's normal urgent alert (every 10
 * minutes, up to one hour) replaces the QR watch's own one, which stops, or is
 * not sent any more for this stale period. Never throws.
 */
async function guestAlertReplacesQrWatch() {
  try {
    const db = getFirestore();
    const ref = db.collection(WAITS_COLLECTION).doc(QR_WAIT_ID);
    if ((await ref.get()).data()?.repeat) await ref.update({ 'repeat.id': 'replaced_by_guest_alert' });
    const qr = await readQr();
    if (qr.stale) await claimOncePerStay(db, staleKey(qr.updatedAtMs));
  } catch (err) {
    console.error('qr watch: its repeats could not be stopped:', err.message || err);
  }
}

/** One repeat of an urgent push (a Cloud Task of the worker): send it, then plan the next one. */
async function runUrgentRepeat({ phone, id, n }) {
  const db = getFirestore();
  const ref = db.collection(WAITS_COLLECTION).doc(String(phone));
  const repeat = (await ref.get()).data()?.repeat;
  let latestOwnerMs = NaN;
  if (repeat && phone !== QR_WAIT_ID) {
    const snap = await db.collection('whatsapp_conversations').doc(String(phone)).collection('messages')
      .where('role', '==', 'owner').where('timestamp', '>=', new Date(repeat.startedAtMs)).get();
    latestOwnerMs = Math.max(...snap.docs.map((d) => toJsDate(d.data().timestamp)?.getTime()).filter(Number.isFinite), -Infinity);
  }
  // The alert about the QR code itself also ends when a new code came.
  const fixed = !!repeat && phone === QR_WAIT_ID && !(await readQr()).stale;
  const d = repeatDecision({ repeat, id, n, latestOwnerMs, nowMs: Date.now(), fixed });
  if (!d.push) {
    console.log(`urgent push repeat ${n}: stopped, ${d.reason}, for`, phone);
    return;
  }
  await ref.update({ 'repeat.count': n });
  if (!d.last) await enqueueWorkerTask({ urgentRepeat: { phone, id, n: n + 1 } }, repeatEveryMs(repeat) / 1000);
  // A phone that is off gets one reminder when it is back, not all of them.
  await pushToAdminDevices(repeatPayload(repeat, n), { urgency: 'high', TTL: repeatEveryMs(repeat) / 1000 }, { urgent: true });
  console.log(`urgent push repeat ${n} sent${d.last ? ' (the last one)' : ''}, for`, phone);
}

/** An urgent alert was opened on a phone (sw.js): its repeats stop. */
async function markAlertSeen(ackToken) {
  if (!/^[0-9a-f]{48}$/.test(String(ackToken || ''))) return false;
  const snap = await getFirestore().collection(WAITS_COLLECTION).where('repeat.ackToken', '==', ackToken).limit(1).get();
  if (snap.empty) return false;
  if (!snap.docs[0].data().repeat.seenAtMs) await snap.docs[0].ref.update({ 'repeat.seenAtMs': Date.now() });
  return true;
}

/** Builds and sends one alert's push. Never throws, so it cannot stop the bot or the WhatsApp alert. */
async function pushOwnerAlert(fields) {
  try {
    if (REPEAT_KINDS.includes(fields.kind) && fields.phone) {
      if (fields.reminder) return await pushReminder(fields);
      const [pushed] = await Promise.all([pushRepeating(fields.phone, urgentPushPayload(fields)), fields.kind === 'qr' ? guestAlertReplacesQrWatch() : null]);
      return pushed;
    }
    return await pushToAdminDevices(urgentPushPayload(fields), {}, { urgent: fields.kind === 'angry' });
  } catch (err) {
    console.error('owner push FAILED:', err.message || err);
    return { ok: false };
  }
}

const OWNER_NOTIFY_WINDOW_MS = 30 * 60 * 1000;

/**
 * Error notifications to the owner: at most one per `key` (error type) per
 * 30 minutes (or `windowMs`), tracked in whatsapp_alert_throttle/{key} so it
 * holds across worker instances. Callers always write the whatsapp_alerts doc
 * themselves, except the stale price data alert (no alert doc per guest).
 */
async function notifyOwnerThrottled(db, ownerPhone, key, alert, push = null, windowMs = OWNER_NOTIFY_WINDOW_MS) {
  if (!ownerPhone && !push) return;
  const ref = db.collection('whatsapp_alert_throttle').doc(String(key).replace(/[^\w-]/g, '_'));
  let send = true;
  try {
    send = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      if (!shouldNotifyNow(snap.exists ? Number(snap.data().lastNotifiedMs) : NaN, now, windowMs)) return false;
      tx.set(ref, { lastNotifiedMs: now, lastText: `${alert.guest}: ${alert.issue}`.slice(0, 300) });
      return true;
    });
  } catch (err) {
    console.warn('notifyOwnerThrottled: throttle check failed, notifying anyway:', err.message || err);
  }
  if (!send) {
    console.log(`notifyOwnerThrottled: owner already notified about "${key}" in the last ${Math.round(windowMs / 60000)} min — WhatsApp notification and push skipped`);
    return;
  }
  // WhatsApp and push side by side; neither can stop the other (both never throw).
  await Promise.all([notifyOwner(ownerPhone, alert), push ? push() : null]);
}

/**
 * True the first time `key` is claimed, false afterwards (atomic create() in
 * whatsapp_alert_throttle). Used for "alert the owner once per stay". A
 * Firestore error counts as a first claim, so an alert is never lost.
 */
async function claimOncePerStay(db, key) {
  const ref = db.collection('whatsapp_alert_throttle').doc(String(key).replace(/[^\w-]/g, '_'));
  try {
    await ref.create({ key, claimedAt: FieldValue.serverTimestamp() });
    return true;
  } catch (err) {
    if (err.code === 6 || /already exists/i.test(err.message || '')) return false;
    console.warn('claimOncePerStay: claim failed, alerting anyway:', err.message || err);
    return true;
  }
}

// ---- Inbound content classification ----------------------------------------

/** Returns the text to store for a message, or a bracketed placeholder for non-text types (see inboundContent.js). */
function classifyIncomingContent(msg) {
  return describeInbound(msg).content;
}

/**
 * Meta can redeliver the same webhook payload (slow/ambiguous response,
 * network retries), which would otherwise rotate whatsapp_pending's
 * batchToken a second time and double-log the conversation. Claims
 * `messageId` exactly once via an atomic create() — no get-then-set race
 * window. Returns true if this is a genuine duplicate (already claimed).
 */
async function isDuplicateMessage(db, messageId) {
  if (!messageId) return false; // no id to dedupe on — process normally
  const seenRef = db.collection('whatsapp_messages_seen').doc(messageId);
  try {
    await seenRef.create({
      messageId,
      // TTL-friendly: point a Firestore TTL policy (console/gcloud, not
      // application code) at this field to auto-expire old dedup records —
      // see README "Duplicate webhook delivery" section.
      processedAt: FieldValue.serverTimestamp(),
    });
    return false; // we just claimed it — first delivery
  } catch (err) {
    if (err.code === 6 || /already exists/i.test(err.message || '')) {
      return true; // ALREADY_EXISTS — a prior delivery already claimed this id
    }
    // Unexpected Firestore error — log and treat as not-a-duplicate so we
    // never silently drop a legitimate message over a transient hiccup.
    console.error(`isDuplicateMessage: create() failed for ${messageId}, proceeding anyway:`, err);
    return false;
  }
}

/** Drops any in-flight debounced batch for a phone. Best-effort. */
async function clearPendingForPhone(db, phone) {
  try {
    await db.collection('whatsapp_pending').doc(phone).delete();
  } catch (err) {
    console.warn('clearPendingForPhone failed:', err.message || err);
  }
}

// ---- Message batching (whatsapp_pending) ------------------------------------

/** Adds `text` to the guest's pending batch, rotating batchToken so any in-flight worker for the old token no-ops. */
async function upsertPendingMessage(db, phone, text, graceSeconds = 0) {
  const batchToken = crypto.randomUUID();
  const pendingRef = db.collection('whatsapp_pending').doc(phone);
  // Stale-conversation grace deadline (ms epoch), set once when the batch starts
  // so later messages in the same burst can't shorten the wait.
  let graceUntilMs = 0;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(pendingRef);
    if (snap.exists) {
      graceUntilMs = Number(snap.data().graceUntilMs) || 0;
      tx.update(pendingRef, {
        messages: FieldValue.arrayUnion(text),
        lastMessageAt: FieldValue.serverTimestamp(),
        batchToken,
        phone,
      });
    } else {
      graceUntilMs = graceSeconds > 0 ? Date.now() + graceSeconds * 1000 : 0;
      tx.set(pendingRef, {
        messages: [text],
        batchStartedAt: FieldValue.serverTimestamp(),
        lastMessageAt: FieldValue.serverTimestamp(),
        batchToken,
        phone,
        ...(graceUntilMs ? { graceUntilMs } : {}),
      });
    }
  });
  return { batchToken, graceUntilMs };
}

/** Deletes whatsapp_pending/{phone} only if its batchToken still matches — avoids racing a newer burst. */
async function deletePendingIfTokenMatches(db, phone, batchToken) {
  const pendingRef = db.collection('whatsapp_pending').doc(phone);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(pendingRef);
    if (snap.exists && snap.data().batchToken === batchToken) {
      tx.delete(pendingRef);
    }
  });
}

/** Enqueues the run that answers a guest's batch after `delaySeconds`. */
async function enqueueBotWorker({ phone, batchToken, delaySeconds }) {
  console.log(`enqueueBotWorker called for phone: ${phone}`);
  await enqueueWorkerTask({ phone, batchToken }, delaySeconds);
}

/** Enqueues a Cloud Task that calls whatsappBotWorker with `body` after `delaySeconds`. Logs and no-ops on failure. */
async function enqueueWorkerTask(body, delaySeconds) {
  const workerUrl = WHATSAPP_BOT_WORKER_URL.value();
  if (!workerUrl) {
    console.error('enqueueBotWorker: WHATSAPP_BOT_WORKER_URL is not configured — see README "Cloud Tasks setup"');
    return;
  }

  try {
    const project  = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || 'sleepy-5c962';
    const client = getTasksClient();
    const queuePath = client.queuePath(project, TASKS_LOCATION, TASKS_QUEUE);
    const invokerSa = WHATSAPP_TASKS_INVOKER_SA.value();

    const task = {
      httpRequest: {
        httpMethod: 'POST',
        url: workerUrl,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify(body)).toString('base64'),
        ...(invokerSa ? { oidcToken: { serviceAccountEmail: invokerSa } } : {}),
      },
      scheduleTime: { seconds: Math.floor(Date.now() / 1000) + Math.max(0, Math.round(delaySeconds)) },
    };

    await client.createTask({ parent: queuePath, task });
  } catch (err) {
    // Widened to cover getTasksClient()/queuePath() too, not just createTask —
    // a client-construction failure used to bypass this log entirely and only
    // surface as a generic "whatsappWebhook error:" from the outer handler.
    console.error('enqueueBotWorker: failed to enqueue task:', err);
  }
}

// -----------------------------------------------------------------------------

let qrCheckedAtMs = 0; // /qr-check: at most one check a minute per instance

exports.whatsappWebhook = onRequest(
  { region: 'europe-west1', cors: true, secrets: ['WEBHOOK_VERIFY_TOKEN', 'META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID', 'ANTHROPIC_API_KEY', 'AVAILABILITY_TEST_TOKEN', 'META_APP_SECRET'] },
  async (req, res) => {
    // GET /availability — owner's test of check_availability (availability.js),
    // protected by the AVAILABILITY_TEST_TOKEN secret. Read-only, sends nothing.
    if (req.method === 'GET' && /\/availability\/?$/.test(req.path || '')) {
      const { status, body } = await availabilityEndpoint(req.query || {}, {
        token: req.get('x-test-token') || req.query.token,
        expected: process.env.AVAILABILITY_TEST_TOKEN,
        load: () => loadAvailabilityData(getFirestore()),
      });
      return res.status(status).json(body);
    }
    // /alert-seen — sw.js on the owner's phone: an urgent alert was opened, stop
    // repeating it. The random token in the alert is the only key; nothing is returned.
    if (/\/alert-seen\/?$/.test(req.path || '')) {
      try {
        const seen = await markAlertSeen(req.query?.t);
        console.log(`whatsappWebhook: urgent alert ${seen ? 'opened, repeats stopped' : 'opened, but its token is unknown or replaced'}`);
      } catch (err) {
        console.error('whatsappWebhook: alert-seen failed:', err.message || err);
      }
      return res.sendStatus(204);
    }
    // /qr-check — called every 15 minutes by scripts/elevator-monitor.js: is the QR
    // code still current? The worker checks again and alerts (it has the push
    // keys). Open to anyone: it returns nothing and can only cause a check.
    if (/\/qr-check\/?$/.test(req.path || '')) {
      try {
        if (Date.now() - qrCheckedAtMs > 60 * 1000) {
          qrCheckedAtMs = Date.now();
          const qr = await readQr();
          const inSeconds = qr.stale ? 0 : dueSoonSeconds(qr);
          const alerted = qr.stale && (await getFirestore().collection('whatsapp_alert_throttle').doc(staleKey(qr.updatedAtMs)).get()).exists;
          if (inSeconds !== null && !alerted) await enqueueWorkerTask({ qrCheck: true }, inSeconds);
        }
      } catch (err) {
        console.error('whatsappWebhook: qr-check failed:', err.message || err);
      }
      return res.sendStatus(204);
    }
    // GET — Meta webhook verification
    if (req.method === 'GET') {
      const mode  = req.query['hub.mode'];
      const token = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      if (mode === 'subscribe' && token === process.env.WEBHOOK_VERIFY_TOKEN) {
        return res.status(200).send(challenge);
      }
      return res.status(403).send('Forbidden');
    }

    // POST — incoming message / echo. Architecture rule: no long waits here — accept
    // work, hand off delayed replies to the Cloud Tasks worker, return 200 fast.
    if (req.method === 'POST') {
      // Only Meta may deliver messages (webhookSignature.js).
      if (!validMetaSignature(req.rawBody, req.get('x-hub-signature-256'), process.env.META_APP_SECRET)) {
        console.warn('whatsappWebhook: REJECTED a POST without a valid Meta signature');
        return res.status(401).send('Unauthorized');
      }
      try {
        const body  = req.body;
        const change = body?.entry?.[0]?.changes?.[0];
        const field = change?.field;
        const value = change?.value;
        const db    = getFirestore();

        // Diagnostic visibility only (no behavior change) — logs the webhook `field`
        // whenever it's anything other than the normal inbound-message type, so we
        // can tell from Cloud Run logs alone whether smb_message_echoes (or any
        // other field) is actually being delivered, without needing dashboard access.
        if (field && field !== 'messages') {
          console.log('whatsappWebhook: received non-messages field:', field, 'value:', console.webhookValueForLog(field, value));
        }

        // CHANGE 3 — coexistence owner echoes (owner/app replied from the WhatsApp Business app).
        // Field name per Meta's Business Coexistence webhook; some accounts may expose it as
        // `message_echoes` instead — check both defensively.
        const echoes = value?.smb_message_echoes || value?.message_echoes;
        if ((value?.smb_message_echoes !== undefined || value?.message_echoes !== undefined) && !(Array.isArray(echoes) && echoes.length > 0)) {
          // Echo field present on the payload but empty or not the array shape we expect —
          // log which parts it has (never the content: guests' messages and phones) so a
          // mismatch in Meta's actual schema is visible, not silent.
          console.log('whatsappWebhook: echo field present but empty/unmatched, value has:', console.webhookValueForLog(field, value));
        }
        if (Array.isArray(echoes) && echoes.length > 0) {
          console.log('whatsappWebhook: smb_message_echoes matched, count:', echoes.length);
          for (const echo of echoes) {
            // An echo is a message the business (owner) sent TO the guest, so the guest's
            // number is `to`, not `from` (which is the business number).
            const guestPhone = normalizePhone(echo.to || echo.recipient_id || echo.from);
            if (!guestPhone) continue;
            const echoText = echo.text?.body || classifyIncomingContent(echo);
            await db.collection('whatsapp_conversations').doc(guestPhone)
              .collection('messages').add({
                role: 'owner',
                content: echoText,
                timestamp: FieldValue.serverTimestamp(),
                metaMessageId: echo.id || null,
              });
            // Owner took over (any mode) — drop any debounced bot batch so the bot
            // cannot talk over the host after they return and reply on iPhone.
            await clearPendingForPhone(db, guestPhone);
          }
          // Owner echoes never enqueue a bot reply.
          return res.sendStatus(200);
        }

        // Meta delivery reports (sent / delivered / read / failed) for messages to
        // the owner's number are logged, so a failed owner alert shows up in the
        // logs; only ids recorded in whatsapp_owner_alerts are called "owner alert".
        if (Array.isArray(value?.statuses) && value.statuses.length) {
          const statusConfig = await getGlobalsConfig(db);
          const ids = ownerStatusIds(value.statuses, statusConfig.ownerPhone);
          if (ids.length) {
            let alertIds = new Set();
            try {
              const snaps = await db.getAll(...ids.map((id) => db.collection(ALERTS_COLLECTION).doc(alertDocId(id))));
              alertIds = new Set(ids.filter((id, i) => snaps[i].exists));
            } catch (err) {
              console.warn('whatsappWebhook: owner alert id lookup failed:', err.message || err);
            }
            for (const line of ownerAlertStatusLines(value.statuses, statusConfig.ownerPhone, alertIds)) {
              console[line.level](`whatsappWebhook: ${line.text}`);
            }
          }
          // A message to a guest that Meta accepted but then failed (e.g. it could
          // not download a video from its link) is only reported here, later.
          for (const line of guestFailedStatusLines(value.statuses, statusConfig.ownerPhone)) {
            console.error(`whatsappWebhook: ${line}`);
          }
        }

        const messages = value?.messages;

        // Status updates / other non-message payloads — acknowledge and exit
        if (!messages || messages.length === 0) {
          return res.sendStatus(200);
        }

        const msg   = messages[0];

        // Dedupe Meta's redelivered webhooks before any other processing —
        // must run before whatsapp_pending's batchToken can rotate a second
        // time for the same physical message.
        if (await isDuplicateMessage(db, msg.id)) {
          console.log(`whatsappWebhook: duplicate message ${msg.id} — already processed, skipping`);
          return res.sendStatus(200);
        }

        const phone = normalizePhone(msg.from);
        if (!phone) return res.sendStatus(200);

        const inbound = describeInbound(msg);
        const text = inbound.content;

        // Reactions (👍 on one of our messages): nothing to answer, no alert —
        // not stored and no bot run.
        if (inbound.action === 'ignore') {
          console.log(`whatsappWebhook: ${text} from`, phone, '— ignored (no reply, not stored)');
          return res.sendStatus(200);
        }

        const convoRef    = db.collection('whatsapp_conversations').doc(phone);
        const messagesRef = convoRef.collection('messages');

        // Last message in the conversation (either side) BEFORE this one, for the
        // stale-conversation grace delay below. Must be read before the add.
        const prevSnap = await messagesRef.orderBy('timestamp', 'desc').limit(1).get();
        const prevAt = prevSnap.empty ? null : toJsDate(prevSnap.docs[0].data().timestamp);

        // Always persist the inbound message first, regardless of bot state
        await messagesRef.add({
          role: 'user',
          content: text,
          timestamp: FieldValue.serverTimestamp(),
          metaMessageId: msg.id || null,
          // Photos: Meta's media id only (never the image); the worker downloads
          // it while the photo is part of the guest's unanswered batch.
          ...(inbound.media ? { media: inbound.media } : {}),
        });

        // Stickers: kept in the history, but no bot run of their own. If the
        // guest also writes text, that text's run sees the sticker.
        if (inbound.action === 'store_only') {
          console.log(`whatsappWebhook: ${text} from`, phone, '— stored, no reply');
          return res.sendStatus(200);
        }

        const config = await getGlobalsConfig(db);

        // CHANGE 1 — hard kill switch. The inbound message is already saved (above,
        // unconditionally); no alert and no Cloud Task while paused — alerts are
        // reserved for when the bot is ON but can't handle something itself.
        if (config.aiBotEnabled === false) {
          // Learning log only (botDecisions.js): the bot is off, nothing was sent.
          await decisionRecorder({ db, phone, guestMessages: [text], serverTimestamp: () => FieldValue.serverTimestamp() })
            .record({ action: 'silent', outcome: 'kill_switch', silentReason: 'kill_switch' });
          return res.sendStatus(200);
        }

        // CHANGE 2 — batch into whatsapp_pending and hand off to the Cloud Tasks worker
        const effectiveMode = resolveEffectiveMode(config);
        const timing = timingSettings(config);

        // Stale-conversation grace: after a long silence, give the owner a chance to
        // answer first. Available mode only (in Away/night the owner isn't expected).
        const stale = effectiveMode === 'available'
          && isConversationStale(prevAt ? prevAt.getTime() : NaN, Date.now(), timing.staleConversationMinutes);

        const { batchToken, graceUntilMs } = await upsertPendingMessage(db, phone, text, stale ? timing.staleGraceSeconds : 0);

        // Away/night still debounce rapid bursts, but don't make the guest wait the full
        // human-first delay — cap at 3s.
        let delaySeconds = replyDelaySeconds(config, effectiveMode);
        if (graceUntilMs) {
          delaySeconds = Math.max(delaySeconds, Math.ceil((graceUntilMs - Date.now()) / 1000));
        }

        await enqueueBotWorker({ phone, batchToken, delaySeconds });

        return res.sendStatus(200);
      } catch (err) {
        console.error('whatsappWebhook error:', err);
        return res.sendStatus(200);
      }
    }

    return res.sendStatus(405);
  }
);

// ---- Deferred worker: builds the reply for one debounced batch --------------

exports.whatsappBotWorker = onRequest(
  {
    region: 'europe-west1',
    // Room for up to three Claude calls (a reply with up to 2 check_availability
    // tool calls), each ~25 s with one retry, plus Firestore reads and the
    // sends; a slow retry must never be cut off mid-send.
    timeoutSeconds: 300,
    // Cold start loads firebase-admin/firestore's full dependency graph
    // (google-gax + @opentelemetry/api + large proto JSON descriptors) —
    // measured locally as needing well over the platform's default (small)
    // memory tier under load, sometimes contending for close to 2GB of V8
    // heap. Underprovisioned memory here is a leading suspect for a cold
    // start that OOM-kills the instance before the handler ever runs.
    memory: '512MiB',
    // Pin the invoker to the Cloud Tasks service account by name, rather than
    // 'private' + a manual `gcloud run services add-iam-policy-binding`. With
    // 'private', Firebase doesn't manage any invoker binding at all, so the
    // manual grant was invisible to deploy's own IAM reconciliation and got
    // wiped on the next deploy. Declaring the principal here makes Firebase
    // (re-)apply this exact Cloud Run Invoker binding on every deploy.
    invoker: 'whatsapp-tasks-invoker@sleepy-5c962.iam.gserviceaccount.com',
    secrets: ['META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID', 'ANTHROPIC_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'],
  },
  async (req, res) => {
    console.log('whatsappBotWorker: raw request received');
    // One bot_decisions document per run (botDecisions.js), written at each
    // exit below after the bot has acted; it never changes what the bot does.
    let rec = null;
    try {
      console.log('whatsappBotWorker: request received', JSON.stringify(req.body).substring(0, 200));

      if (req.body?.urgentRepeat) {
        await runUrgentRepeat(req.body.urgentRepeat);
        return res.sendStatus(200);
      }

      if (req.body?.qrCheck) {
        await alertStaleQr();
        return res.sendStatus(200);
      }

      const { phone, batchToken } = req.body || {};
      if (!phone || !batchToken) {
        console.error('whatsappBotWorker: STOPPED — missing phone or batchToken in payload');
        return res.sendStatus(200); // malformed task — don't retry
      }

      const db = getFirestore();
      const config = await getGlobalsConfig(db);
      console.log('whatsappBotWorker: config loaded, aiBotEnabled:', config.aiBotEnabled, 'botMode:', config.botMode);

      // Kill switch may have flipped after the task was enqueued
      if (config.aiBotEnabled === false) {
        console.log('whatsappBotWorker: STOPPED — aiBotEnabled is false for', phone);
        await decisionRecorder({ db, phone, serverTimestamp: () => FieldValue.serverTimestamp() })
          .record({ action: 'silent', outcome: 'kill_switch', silentReason: 'kill_switch' });
        return res.sendStatus(200);
      }

      const pendingRef = db.collection('whatsapp_pending').doc(phone);
      const pendingSnap = await pendingRef.get();
      // Note: Admin SDK — `exists` is a boolean property here, not a method (unlike the
      // client/Web SDK's `exists()`). Using () would throw "not a function" at runtime.
      console.log('whatsappBotWorker: looking for pending doc at path:', `whatsapp_pending/${phone}`, 'exists:', pendingSnap.exists);
      console.log('whatsappBotWorker: task batchToken:', batchToken, 'firestore batchToken:', pendingSnap.exists ? pendingSnap.data().batchToken : 'DOC_NOT_FOUND');
      if (!pendingSnap.exists) {
        console.log('whatsappBotWorker: STOPPED — no whatsapp_pending doc for', phone);
        return res.sendStatus(200);
      }

      const pending = pendingSnap.data();
      console.log('whatsappBotWorker: processing phone:', phone, 'messages count:', (pending.messages || []).length);
      // A newer message arrived and rescheduled work under a fresh token — this run is stale
      if (pending.batchToken !== batchToken) {
        console.log('whatsappBotWorker: STOPPED — stale batchToken for', phone, '(pending has a newer batch)');
        return res.sendStatus(200);
      }

      const effectiveMode = resolveEffectiveMode(config);
      const convoRef        = db.collection('whatsapp_conversations').doc(phone);
      const convoMessagesRef = convoRef.collection('messages');
      const combinedGuestText = (pending.messages || []).join('\n');
      rec = decisionRecorder({ db, phone, guestMessages: pending.messages || [], mode: effectiveMode, serverTimestamp: () => FieldValue.serverTimestamp() });
      const recordSilent = (reason) => rec.record({ action: 'silent', outcome: reason, silentReason: reason });

      // CHANGE 5 — owner mute, in ALL modes. The bot stays silent for
      // ownerMuteMinutes after any manual owner message (flat timer from that
      // message, independent of guest activity). A guest message that arrives
      // DURING the mute is deferred and answered when it expires (see
      // ownerMuteDecision); an owner reply at or after this batch started means
      // the owner addressed it, so it is dropped. Available-only used to miss the
      // Away incident: the host returned, answered, and the bot still talked over them.
      const { ownerMuteMinutes, ownerSilenceWindowMinutes } = timingSettings(config);
      const batchStartDate = toJsDate(pending.batchStartedAt || pending.lastMessageAt);
      const ownerMuteCutoff = () => new Date(ownerMuteCutoffMs(
        Date.now(),
        batchStartDate ? batchStartDate.getTime() : NaN,
        ownerMuteMinutes
      ));
      // Newest owner message inside the mute/batch window (NaN if none). Fetched
      // without orderBy/limit (same query shape as before) and reduced in JS.
      const latestOwnerMs = async () => {
        const snap = await convoMessagesRef
          .where('role', '==', 'owner')
          .where('timestamp', '>=', ownerMuteCutoff())
          .get();
        const times = snap.docs
          .map((d) => toJsDate(d.data().timestamp))
          .filter(Boolean)
          .map((d) => d.getTime());
        return times.length ? Math.max(...times) : NaN;
      };
      const muteDecision = async () => ownerMuteDecision({
        nowMs: Date.now(),
        batchStartMs: batchStartDate ? batchStartDate.getTime() : NaN,
        latestOwnerMs: await latestOwnerMs(),
        muteMinutes: ownerMuteMinutes,
      });
      const decision = await muteDecision();
      if (decision.action === 'drop') {
        console.log('whatsappBotWorker: STOPPED — owner replied since this batch started for', phone);
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent('owner_replied');
        return res.sendStatus(200);
      }
      // Guest wrote during the owner's mute: the guest gets nothing now. The batch
      // is kept and answered when the mute expires, unless the owner replies again
      // first (their echo clears whatsapp_pending, so the deferred run then finds
      // nothing and stays silent). But a real emergency must not wait (owner, 13
      // Dec): the first run of the batch ("quiet") still works out the reply and,
      // when that is a new urgent alert, tells the owner, and only the owner.
      // What the guest wrote in the quiet time is never answered after it ends (owner,
      // 17 Dec): a batch that began in it keeps the quiet rules even when this run
      // comes after the end, and when the guest wrote again after the end, only
      // those new messages are answered. Only the emergency flow is kept for the end.
      let ownerBeforeBatchMs = NaN;
      if (decision.action === 'proceed' && batchStartDate) {
        const before = await convoMessagesRef.where('role', '==', 'owner').where('timestamp', '>=', new Date(batchStartDate.getTime() - ownerMuteMinutes * 60 * 1000)).get();
        const times = before.docs.map((d) => toJsDate(d.data().timestamp)?.getTime()).filter((ms) => Number.isFinite(ms) && ms < batchStartDate.getTime());
        if (times.length) ownerBeforeBatchMs = Math.max(...times);
      }
      const quietRun = quietPlan({
        decision,
        nowMs: Date.now(),
        batchStartMs: batchStartDate ? batchStartDate.getTime() : NaN,
        lastMessageMs: toJsDate(pending.lastMessageAt)?.getTime() ?? NaN,
        latestOwnerMs: decision.action === 'defer' ? NaN : ownerBeforeBatchMs,
        muteMinutes: ownerMuteMinutes,
        quietChecked: pending.quietCheckedFor === batchToken,
      });
      if (quietRun.keepFromMs) {
        // Keep only the guest's messages from after the quiet time, then answer them in a fresh run.
        const after = (await convoMessagesRef.where('role', '==', 'user').where('timestamp', '>=', new Date(quietRun.keepFromMs)).get()).docs
          .map((d) => d.data())
          .sort((a, b) => (toJsDate(a.timestamp)?.getTime() || 0) - (toJsDate(b.timestamp)?.getTime() || 0));
        const texts = after.map((m) => String(m.content || '')).filter(Boolean);
        const kept = texts.length ? texts : (pending.messages || []).slice(-1);
        const startAt = toJsDate(after[0]?.timestamp) || new Date(quietRun.keepFromMs);
        const rewritten = await db.runTransaction(async (tx) => {
          const now = await tx.get(pendingRef);
          if (!now.exists || now.data().batchToken !== batchToken) return false;
          tx.update(pendingRef, { messages: kept, batchStartedAt: startAt, quietCheckedFor: FieldValue.delete(), waitUpdateFor: FieldValue.delete() });
          return true;
        });
        console.log(`whatsappBotWorker: messages from the host's quiet time left to the host, ${kept.length} newer message(s) answered in a fresh run, for`, phone);
        if (rewritten) await enqueueBotWorker({ phone, batchToken, delaySeconds: 0 });
        return res.sendStatus(200);
      }
      const quiet = quietRun.quiet;
      const quietEndMs = quiet ? quietRun.endMs : NaN;
      const deferToMuteEnd = async () => {
        const deferSeconds = Math.max(0, Math.ceil((quietEndMs - Date.now()) / 1000)) + 2;
        console.log('whatsappBotWorker: DEFERRED — owner mute active, re-enqueueing in', deferSeconds, 's for', phone);
        await enqueueBotWorker({ phone, batchToken, delaySeconds: deferSeconds });
        return res.sendStatus(200);
      };
      /** Marks this batch (unless the guest wrote again meanwhile); false when it was replaced or answered. */
      const markPending = (fields) => db.runTransaction(async (tx) => {
        const now = await tx.get(pendingRef);
        if (!now.exists || now.data().batchToken !== batchToken) return false;
        tx.update(pendingRef, fields);
        return true;
      });
      if (quiet) {
        if (pending.quietCheckedFor === batchToken) return await deferToMuteEnd();
        if (!(await markPending({ quietCheckedFor: batchToken }))) return res.sendStatus(200);
      }

      // The messages of the CURRENT stay (after the phone's most recent
      // checkout that ended a stay; a back-to-back extension is the same stay,
      // see stayContext.js), fetched once and reused for
      // every history-based check below: owner continuation silence (CHANGE F),
      // short-ack / escalation-nudge silence (CHANGE 6), and Claude's history,
      // which carries the Host: lines and [VIDEO_SENT:id] markers the prompt's
      // already-answered and video-already-sent rules read. A previous stay's
      // messages must never count as the current conversation.
      const { recentNewestFirst, stayStartMs } = await loadCurrentStayHistory(db, phone, Date.now());
      if (Number.isFinite(stayStartMs)) {
        console.log('whatsappBotWorker: history scoped to current stay, after', new Date(stayStartMs).toISOString(), 'for', phone);
      }

      // CHANGE F — owner continuation silence: the most recent owner message (not
      // necessarily the directly preceding one) is still fresh (within
      // ownerSilenceWindowMinutes) and the guest's follow-up isn't a clear new
      // topic (approximated here the same way CHANGE 6 does: a short ack).
      const lastOwnerMsg = findMostRecentOwnerMessage(recentNewestFirst);
      // Open urgent wait (urgentWait.js): an urgent alert the host has not
      // answered. A nudge is then not silenced below (it gets an update, at most
      // one every 20 minutes), and neither is a photo sent meanwhile.
      const waitRef = db.collection(WAITS_COLLECTION).doc(phone);
      const waitState = (await waitRef.get()).data();
      const wait = openWait(waitState, toJsDate(lastOwnerMsg?.timestamp)?.getTime(), Date.now());
      // After the handover a plain nudge needs no model call; before it, it gets the next step.
      const nudgeInWait = !!wait?.handedAtMs && isWaitingNudge(combinedGuestText);
      // The guest's answer to the one-night cash offer (automatic extension, off
      // unless globals/config autoExtendMode is set): before the short-ack silence,
      // because "Yes" is an answer here.
      if (!quiet && !wait && extendMode(config) !== 'off') {
        const answered = await handleAgreement({
          db,
          mode: extendMode(config),
          phone,
          guestText: combinedGuestText,
          recentNewestFirst,
          nowMs: Date.now(),
          lastMessageMs: toJsDate(pending.lastMessageAt)?.getTime() || Date.now(),
          findGuest: () => findCurrentGuestForm(db, phone, Date.now()),
          stillCurrent: async () => {
            const nowPending = await pendingRef.get();
            return preSendDecision({ pendingExists: nowPending.exists, pendingToken: nowPending.data()?.batchToken, batchToken, muteAction: nowPending.exists ? (await muteDecision()).action : undefined }) === 'send';
          },
          send: async (body) => {
            const r = await sendWhatsAppChecked({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body } });
            if (r.ok) await convoMessagesRef.add({ role: 'assistant', content: body, timestamp: FieldValue.serverTimestamp(), repliesToMs: toJsDate(pending.lastMessageAt)?.getTime() || Date.now() });
            return r;
          },
          finish: () => deletePendingIfTokenMatches(db, phone, batchToken),
          alert: alertExtension,
          log: console,
        });
        if (answered) {
          console.log('whatsappBotWorker: the guest answered the one-night offer, handled by the extension flow, for', phone);
          await recordSilent('extension_agreed');
          return res.sendStatus(200);
        }
      }
      if (lastOwnerMsg) {
        const ownerAt = toJsDate(lastOwnerMsg.timestamp);
        const withinWindow = ownerAt && (Date.now() - ownerAt.getTime()) < ownerSilenceWindowMinutes * 60 * 1000;
        if (withinWindow && !awaitsDoorAnswer(wait) && (
          isShortAcknowledgement(combinedGuestText)
          || (!wait && isWaitingFollowUpAfterEscalation(combinedGuestText, lastOwnerMsg.content))
          || (!wait && isNonTextPlaceholderOnly(combinedGuestText))
        )) {
          console.log('whatsappBotWorker: STOPPED — owner continuation silence (within window + short ack/waiting nudge/non-text) for', phone);
          await deletePendingIfTokenMatches(db, phone, batchToken);
          await recordSilent('owner_recently_active');
          return res.sendStatus(200);
        }
      }

      // CHANGE 6 — guest only said "okay"/"thanks" after the host (or the bot)
      // already closed the topic in the immediately preceding turn.
      // ("Yes" to "Are you at the glass door?" is an answer, not an "okay".)
      if (!(wait && isWaitingNudge(combinedGuestText)) && !awaitsDoorAnswer(wait) && shouldStaySilentFromHistory(recentNewestFirst, combinedGuestText)) {
        console.log('whatsappBotWorker: STOPPED — short-ack-after-owner/assistant silence for', phone);
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent('closed_topic');
        return res.sendStatus(200);
      }

      // Guest lookup: the WhatsApp check-in form for the current or upcoming
      // stay, phones compared by digits (see guestLookup.js). Only past or
      // cancelled forms -> returning guest with no current form.
      const guestMatch = await findCurrentGuestForm(db, phone, Date.now());

      let guestName    = 'Guest';
      let roomCode     = '';
      let checkinDate  = '';
      let checkoutDate = '';
      let hasFilledForm = false;

      if (guestMatch) {
        hasFilledForm = true;
        guestName = guestMatch.form.name || 'Guest';
        if (guestMatch.reservation) {
          roomCode     = guestMatch.reservation.roomCode || '';
          checkinDate  = guestMatch.reservation.checkin || '';
          checkoutDate = guestMatch.reservation.checkout || '';
        }
      }

      // No check-in form for this phone: is the booking in our system? Searched
      // by a confirmation number or the full name the guest wrote (read-only,
      // bookingLookup.js). A found booking gives the room and dates, so the guest
      // gets that property's facts (or the other-property silence below); the
      // form stays "no". Not found -> the "new bookings take up to 10 minutes" rule.
      const lookup = guestMatch ? null : await lookupBooking(db, { guestTexts: guestTextsFrom(recentNewestFirst, combinedGuestText) });
      if (lookup?.status === 'found') {
        roomCode     = lookup.roomCode;
        checkinDate  = lookup.checkin;
        checkoutDate = lookup.checkout;
        console.log(`whatsappBotWorker: booking found by ${lookup.via} (${lookup.roomCode}), no form, for`, phone);
      }

      // Freedom Square (tab-*) / Orbeliani (orb-*) bookings: every scenario in
      // the prompt is Shartava-specific, so the bot sends nothing and the owner
      // is alerted, once per conversation per stay. Decided by the booking's room
      // code in code, before Claude is called (replaces the old keyword-based
      // sticky silence, which also silenced Shartava guests who only mentioned
      // Freedom Square as a landmark).
      const bookingRoom = roomCode || guestMatch?.form?.aptId || '';
      const otherProperty = otherPropertyForRoom(bookingRoom);
      rec.set({ room: bookingRoom || null, property: propertyForRoom(bookingRoom) });
      if (otherProperty && quiet) {
        // The host is in this chat already: nothing is kept for the end of the quiet time (owner, 17 Dec).
        console.log('whatsappBotWorker: STOPPED — other property, the host is handling this chat, for', phone);
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent('owner_handling');
        return res.sendStatus(200);
      }
      if (otherProperty) {
        const stayKey = guestMatch?.reservation?.reservationNumber
          || String(guestMatch?.form?.matchedReservationId || '').split('_')[0]
          || guestMatch?.form?.arrivalDate || lookup?.reservationNumber || bookingRoom;
        const firstThisStay = await claimOncePerStay(db, `other_property_${phone}_${stayKey}`);
        if (firstThisStay) {
          await writeAlert(db, {
            reason: 'other_property',
            phone,
            guestName,
            room: bookingRoom,
            message: combinedGuestText,
            mode: effectiveMode,
          });
          await Promise.all([
            config.ownerPhone ? notifyOwner(config.ownerPhone, { guest: ownerAlertGuest(guestName, bookingRoom), issue: `${otherProperty} guest wrote: ${combinedGuestText}` }) : null,
            pushOwnerAlert({ kind: 'escalation', guestName, roomCode: bookingRoom, guestText: combinedGuestText, reason: `${otherProperty} guest wrote`, phone }),
          ]);
          console.log(`whatsappBotWorker: STOPPED — ${otherProperty} booking (${bookingRoom}); nothing sent, owner alerted (first message this stay), for`, phone);
        } else {
          console.log(`whatsappBotWorker: STOPPED — ${otherProperty} booking (${bookingRoom}); nothing sent, owner already alerted this stay, for`, phone);
        }
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await rec.record({ action: firstThisStay ? 'escalated' : 'silent', outcome: 'other_property', silentReason: 'other_property', escalated: firstThisStay });
        return res.sendStatus(200);
      }

      let memoryContext = '';
      const guestDoc = await db.collection('whatsapp_guests').doc(phone).get();
      if (guestDoc.exists) {
        const summary = guestDoc.data().summary;
        if (Array.isArray(summary) && summary.length > 0) {
          memoryContext = `\nPrevious stay notes for this guest: ${summary.map((s) => `- ${s}`).join(' ')}`;
        }
      }
      // Returning guest on a new visit, decided here (not by the model): an
      // earlier stay ended more than 1 day before this stay's check-in.
      // Back-to-back bookings are one stay (guestLookup.js stayChain). The
      // latest summarized stay (whatsapp_guests lastStay) is an earlier stay
      // too; one that ended after this stay's check-in is ignored.
      const lastStay = guestDoc.exists ? guestDoc.data().lastStay : null;
      const stayStart = guestMatch?.stayStart || checkinDate || guestMatch?.form?.arrivalDate || '';
      const stayEnd = guestMatch?.stayEnd || checkoutDate;
      const returning = isReturningGuest({
        stayStart,
        previousCheckouts: [...(guestMatch?.previousCheckouts || []), ...(lastStay?.checkout ? [lastStay.checkout] : [])],
      });

      // Owner echoes map to an assistant turn prefixed "Host: " so the model knows
      // a human already responded (current stay only — see above).
      // Each line is labelled with how long ago it was sent (e.g. "[2 days ago]")
      // so the model can tell old messages from new ones — see MESSAGE TIMES.
      // The history always ends with the guest's unanswered message(s): the API
      // rejects one that ends with a bot reply or Host line (400 -> generic
      // fallback reply). Nothing unanswered -> nothing to reply to.
      const prepared = prepareClaudeHistory(recentNewestFirst, Date.now());
      if (prepared.silent) {
        console.log('whatsappBotWorker: STOPPED — no unanswered guest message (history ends with a bot/Host reply), Claude not called, for', phone);
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent('nothing_unanswered');
        return res.sendStatus(200);
      }
      // Photos in the guest's unanswered batch go to Claude as images (newest 4;
      // older photos stay "[image]" text in the history). Downloaded from Meta
      // now, passed through, never stored. A failed download keeps "[image]".
      // A passport or ID is never passed through (idPhoto.js): the guest is
      // asked to upload it on their check-in page.
      const photos = photosToAttach(prepared.unanswered);
      const downloads = new Map();
      // idPhoto on a saved message: an ID already dealt with by an earlier try of this run.
      let idSent = namesIdDocument(combinedGuestText) || prepared.unanswered.some((m) => m?.idPhoto);
      for (const p of photos) {
        let d = await downloadMetaMedia({ mediaId: p.mediaId, accessToken: process.env.META_ACCESS_TOKEN });
        if (d.ok) {
          const seen = await checkIdPhoto({ base64: d.base64 });
          if (!seen.ok) d = { ok: false, reason: seen.reason };
          else if (seen.identity) {
            idSent = true;
            d = { ok: false, reason: 'identity document, not passed on' };
            const gone = await forgetPhoto({
              mediaId: p.mediaId,
              accessToken: process.env.META_ACCESS_TOKEN,
              removeReference: async (id) => {
                const hit = await convoRef.collection('messages').where('media.id', '==', id).get();
                await Promise.all(hit.docs.map((doc) => doc.ref.update({ media: FieldValue.delete(), idPhoto: true })));
                return hit.size;
              },
            });
            console.log(`whatsappBotWorker: ID picture deleted at Meta: ${gone.deletedAtMeta}, saved references removed: ${gone.cleared}, for`, phone);
          }
        }
        downloads.set(p.index, d);
        if (d.ok) console.log(`whatsappBotWorker: photo ${p.mediaId} attached (${d.mimeType}, ${d.bytes} bytes) for`, phone);
        else console.warn(`whatsappBotWorker: photo ${p.mediaId} not attached, using "[image]" text — ${d.reason} — for`, phone);
      }
      const history = attachPhotos(prepared.messages, prepared.unansweredCount, downloads);

      // CHANGE G — inject the current Tbilisi hour so the model can apply
      // hour-dependent scenarios (e.g. cleaning staff availability).
      // Facts come from the shared knowledge base (read-only; the seed if Firestore has none),
      // live data (check-in page state, next arrival, service prices) from Firestore, read-only.
      const kb = await loadKnowledgeBase(db);
      // WiFi only from the check-in page data (several units share a network).
      const wifi = await loadUnitWifi(db, bookingRoom);
      const live = await loadLiveStay(db, { roomCode: bookingRoom, form: guestMatch?.form, reservation: guestMatch?.reservation, stay: { checkin: stayStart, checkout: stayEnd } });
      // Timing for the whole stay: a back-to-back booking starting today is not an arrival day.
      const timing = stayTiming({ checkin: stayStart, checkout: stayEnd }, Date.now());
      timing.checkinOpen = checkinOpenWithLiveData(timing.checkinOpen, live.page);
      rec.set({
        stayMoment: stayStart || stayEnd ? stayMoment(timing, stayStart) : 'unknown',
        unitType: kb.units?.[String(bookingRoom).trim().toLowerCase()]?.type || null,
      });
      // The host's messages in this chat (owner, 16 Dec): the last 14 days, for a deal the host
      // made (a price, extra nights, a special deal), and the quiet time, for owner handling.
      let ownerDeal = false;
      let ownerHandlingTexts = [];
      try {
        const ownerRecent = (await convoMessagesRef.where('role', '==', 'owner').where('timestamp', '>=', new Date(Date.now() - DEAL_LOOKBACK_DAYS * 864e5)).get()).docs.map((d) => d.data());
        ownerDeal = ownerDealIn(ownerRecent.map((m) => String(m.content || '')));
        ownerHandlingTexts = ownerRecent.filter((m) => (quiet ? quietEndMs : Date.now()) - (toJsDate(m.timestamp)?.getTime() || 0) <= ownerMuteMinutes * 60 * 1000).map((m) => String(m.content || ''));
      } catch (err) {
        console.warn('whatsappBotWorker: the host\'s recent messages could not be read:', err?.message || err);
      }
      if (ownerDeal) console.log('whatsappBotWorker: the host made a deal in this chat (last 14 days): no price or offer of our own, for', phone);
      // A "Hello?" chasing messages left to the host (owner, 17 Dec): nothing to the guest;
      // when the host has not written here for 60 minutes, one push to the host.
      const nudge = quiet || wait ? null : heldNudgeAction({
        held: leftToHost(recentNewestFirst, { muteMinutes: ownerMuteMinutes, nowMs: Date.now(), batchTexts: pending.messages || [] }),
        guestText: combinedGuestText,
        lastOwnerMs: toJsDate(lastOwnerMsg?.timestamp)?.getTime() ?? NaN,
        nowMs: Date.now(),
      });
      if (nudge) {
        const ownerAtMs = toJsDate(lastOwnerMsg?.timestamp)?.getTime();
        if (nudge === 'push' && await claimOncePerStay(db, `held_nudge_${phone}_${ownerAtMs || 'none'}`)) {
          const mins = Number.isFinite(ownerAtMs) ? Math.round((Date.now() - ownerAtMs) / 60000) : null;
          await pushOwnerAlert({ kind: 'escalation', guestName, roomCode: bookingRoom, guestText: combinedGuestText, phone, reason: `Guest is waiting for your answer${mins ? ` (you last wrote ${mins} min ago)` : ''}` });
          console.log('whatsappBotWorker: guest is chasing messages left to the host, push sent to the host, nothing to the guest, for', phone);
        } else {
          console.log(`whatsappBotWorker: STOPPED — guest is chasing messages left to the host (${nudge === 'push' ? 'push already sent' : 'host wrote under 60 min ago'}), nothing sent, for`, phone);
        }
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent(nudge === 'push' ? 'left_to_host_push' : 'left_to_host_nudge');
        return res.sendStatus(200);
      }
      const guestContext = [
        `Guest name: ${guestName}`,
        `Room/apartment type: ${roomCode || 'unknown'}`,
        `Check-in: ${stayStart || 'unknown'}`,
        `Checkout: ${stayEnd || 'unknown'}`,
        ...backToBackLines({ bookings: guestMatch?.bookings, checkin: checkinDate, checkout: checkoutDate }),
        `Filled check-in form: ${hasFilledForm ? 'yes' : 'no'}`,
        `CURRENT_TBILISI_HOUR: ${tbilisiHour()}`,
        // Check-in timing computed here in Tbilisi time, so the entrance and
        // door-code scenarios never have to work it out from the hour.
        ...stayTimingContextLines(timing),
        ...checkinDayLines(stayStart, timing),
        ...returningGuestLines(returning),
        // Rule B: nights over the whole stay (back-to-back bookings together).
        ...stayLengthLines({ checkin: stayStart, checkout: stayEnd }, Number(kb.policies?.longStay?.overNights) || 5),
        ...unitFactLines(kb, bookingRoom, wifi),
        ...languageHintLines(combinedGuestText),
        ...(idSent ? [ID_CONTEXT_LINE] : []),
        ...bookingLookupLines(lookup, kb.properties?.[propertyIdForRoom(kb, lookup?.roomCode)]?.name),
        ...liveContextLines(live),
        ...waitContextLines(wait, Date.now(), bookingRoom),
        // The host is writing in this chat: only fact answers (ownerHandling.js).
        ...(quiet ? [HANDLING_CONTEXT_LINE] : []),
        // After it: what the guest wrote in the quiet time is left to the host (owner, 17 Dec).
        ...(quiet ? [] : leftToHostLines(recentNewestFirst, { muteMinutes: ownerMuteMinutes, nowMs: Date.now(), batchTexts: pending.messages || [] })),
        ...(ownerDeal ? [DEAL_CONTEXT_LINE] : []),
      ].join('\n') + memoryContext;

      const modeContext = buildModeContext(effectiveMode, config.ownerPhone);
      // Prompt caching: the long fixed SYSTEM_PROMPT is the cached prefix; the
      // per-guest part (guest context, mode, times) comes after the breakpoint.
      const systemPrompt = renderSystemPrompt(kb);
      const system = buildCachedSystem(systemPrompt, `${guestContext}\n\n${modeContext}`);
      rec.set({ promptHash: promptHash(systemPrompt) });

      // check_availability (availability.js): free Shartava units by kitchen
      // choice, the Booking.com price for the stay and a Booking.com link, from
      // live_rates, read-only. Every call is logged and kept in
      // bot_decisions.toolCalls.
      const toolLog = [];
      let lastQuote = null; // last tool result with a ready-made price reply (enforceQuoteReply)
      // check_extension (extension.js): extra nights for this guest's own unit
      // type, from their booking (room, the whole stay's checkout, guest count).
      // The owner alert goes out after the reply reached the guest (below).
      let lastExtension = null; // { result, alert } of the last check_extension call
      const extensionUnitType = kb.units?.[String(bookingRoom).trim().toLowerCase()]?.type || null;
      const extensionStay = {
        roomCode: bookingRoom,
        checkout: stayEnd,
        guests: Number(guestMatch?.reservation?.guestCount) || Number(guestMatch?.form?.guests) || Number(lookup?.guests) || 0,
        unitType: extensionUnitType,
        // The other rooms of the category, for the owner's alert when the guest's own room is taken.
        categoryRooms: extensionUnitType ? Object.keys(kb.units).filter((r) => kb.units[r]?.type === extensionUnitType).sort() : [],
        // Booking not matched: the bot asks for the full name once; after that, "check with the host".
        nameAsked: nameAskedIn(recentNewestFirst.filter((m) => m.role === 'assistant').map((m) => m.content)),
        // The host already agreed a price or deal with this guest: no price or offer of our own.
        ownerDeal,
      };
      const runTool = async (name, input) => {
        if (name === CHECK_EXTENSION_TOOL.name) {
          const ext = await runExtensionTool(input, { stay: extensionStay, load: () => loadAvailabilityData(db), loadBookings: (from) => bookingsFrom(db, from) });
          console.log(`whatsappBotWorker: check_extension ${ext.query.room || 'no room'}, checkout ${ext.query.checkout || 'unknown'}, new checkout ${ext.query.newCheckOut || '-'}, extra nights ${ext.query.extraNights}: ${ext.summary} — for`, phone);
          toolLog.push({ name, input: ext.query, summary: ext.summary });
          if (ext.result?.replyEnglish) lastExtension = ext;
          if (ext.staleMinutes !== null) staleMinutes = ext.staleMinutes;
          return ext.result;
        }
        if (name !== CHECK_AVAILABILITY_TOOL.name) return { ok: false, error: `unknown tool ${name}` };
        const guestTexts = history.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join(' ')));
        const { query, result, summary, staleMinutes: age } = await runAvailabilityTool(input, {
          load: () => loadAvailabilityData(db),
          guestTexts,
          // What the bot already asked or offered in the last 3 days: never twice.
          assistantTexts: recentNewestFirst.filter((m) => m.role === 'assistant' && Date.now() - (toJsDate(m.timestamp)?.getTime() || 0) < 3 * 24 * 3600 * 1000).map((m) => m.content),
        });
        console.log(`whatsappBotWorker: check_availability ${query.checkIn} to ${query.checkOut}, ${query.adults} adult(s), ${query.children} child(ren), kitchen ${query.kitchen}: ${summary} — for`, phone);
        toolLog.push({ name, input: query, summary });
        if (result?.replyEnglish) lastQuote = result;
        if (age !== null) staleMinutes = age;
        return result;
      };
      // Price data older than 30 minutes: the guest gets the unit and the
      // Booking.com link without a price, and the owner gets one WhatsApp and
      // push alert per hour at most (not one per guest, no alert doc).
      let staleMinutes = null;
      let staleAlertSent = false;
      const alertStalePriceData = async () => {
        if (staleMinutes === null || staleAlertSent || quiet) return;
        staleAlertSent = true;
        const age = staleMinutes < 0 ? 'missing' : `${staleMinutes} minutes old`;
        const issue = `Price data (live_rates) is ${age}: live_rates_sync has not run. Guests get the Booking.com link without a price until it runs.`;
        await notifyOwnerThrottled(db, config.ownerPhone, 'stale_price_data', { guest: 'Bot prices', issue },
          () => pushToAdminDevices({ title: 'Price data is out of date', body: `live_rates is ${age}. Guests get the Booking.com link without a price.`, url: '/checkin-admin', tag: 'wa-stale-price-data' }),
          60 * 60 * 1000);
      };
      const askClaude = async (sys) => {
        const r = await callClaudeWithTools({ apiKey: process.env.ANTHROPIC_API_KEY, system: sys, messages: history, tools: quiet ? [] : [CHECK_AVAILABILITY_TOOL, CHECK_EXTENSION_TOOL], runTool });
        r.usages.forEach((u) => rec.addUsage(u));
        rec.set({ toolCalls: toolLog.length ? [...toolLog] : null });
        await alertStalePriceData();
        return r;
      };

      // In an open urgent wait, a plain nudge ("hello?") and a batch that an
      // earlier run already kept for the next update need no model call.
      const preset = nudgeInWait || (!!wait?.handedAtMs && pending.waitUpdateFor === batchToken);
      if (!preset) console.log('whatsappBotWorker: calling Claude for phone:', phone);
      const claude = preset
        ? { ok: true, text: '[WAIT_UPDATE]', model: null, calls: 0, attempts: 0, usages: [] }
        : await askClaude(system);
      console.log(`whatsappBotWorker: Claude usage (${claude.model}, ${claude.calls} call(s), ${claude.attempts} attempt(s) on the last): ${claude.usages.map(formatUsage).join(' | ')}`);
      rec.set({ model: claude.model || null });

      // Owner alerts' {{1}}: "<name> / <property> <room>" (or "unknown property").
      const label = ownerAlertGuest(guestName, bookingRoom);
      // Push notification for escalations, urgent alerts and bot errors (opts.push = kind).
      const pushUrgent = (opts) => pushOwnerAlert({
        kind: opts.push, guestName, roomCode: bookingRoom, guestText: combinedGuestText, reason: opts.reason, phone, reminder: opts.reminder,
      });
      if (!claude.ok) {
        // Nothing is sent to the guest (no generic fallback). The pending batch is
        // kept, so the guest's message is answered together with their next one.
        // The alert doc is always written; the owner's WhatsApp notification is
        // limited to one per error type per 30 minutes.
        console.error(`whatsappBotWorker: STOPPED — Claude failed after ${claude.attempts} attempt(s): ${claude.errorType}${claude.status ? ` (HTTP ${claude.status})` : ''}: ${claude.message} — nothing sent to the guest, ${quiet ? 'quiet-time batch dropped' : 'pending batch kept'}, for`, phone);
        await writeAlert(db, {
          reason: 'bot_error',
          phone,
          guestName,
          room: roomCode,
          message: combinedGuestText,
          mode: effectiveMode,
          errorType: claude.errorType,
          errorMessage: claude.message,
        });
        await notifyOwnerThrottled(db, config.ownerPhone, `claude_${claude.errorType}`, { guest: label, issue: `Bot could not reply: ${describeClaudeError(claude)}` }, () => pushUrgent({ push: 'bot_error', reason: `Bot could not reply: ${describeClaudeError(claude)}` }));
        // In the host's quiet time the batch is not kept: what the guest wrote then is
        // never answered after it ends (owner, 17 Dec); the owner has the alert.
        if (quiet) await deletePendingIfTokenMatches(db, phone, batchToken);
        await rec.record({ action: 'error', outcome: 'claude_failed', silentReason: 'claude_failed', errorType: claude.errorType || null });
        return res.sendStatus(200);
      }

      // Strip any history time label the model copied into its reply, before any
      // tag parsing.
      const aiReply = stripTimeLabels(claude.text);
      console.log('whatsappBotWorker: Claude responded, length:', aiReply.length, 'attempts:', claude.attempts);
      // Never send the same video a third time in a conversation (videos.js).
      // A reply that quotes prices starts with the list check_availability built
      // (every free unit, exact prices), then the model's answer to anything
      // else the guest asked: enforceQuoteReply. A voice message sent with text
      // or a photo gets no voice reply: dropVoiceReplyWhenTextSent.
      const toPlan = (raw) => {
        const p = capMediaResend(parseAiReply(raw), recentNewestFirst.filter((m) => m.role === 'assistant').map((m) => m.content));
        if (!p.text) return p;
        // No availability check yet, so no dates: the question is about the dates only.
        const own = toolLog.length ? p.text : onlyDatesQuestion(p.text, recentNewestFirst.filter((m) => m.role === 'user').map((m) => m.content));
        const text = dropVoiceReplyWhenTextSent(enforceQuoteReply(enforceExtensionReply(own, lastExtension?.result), lastQuote), prepared.unanswered);
        // The extension reply's owner alert is sent in code below (with the
        // nights), so an [ESCALATE] the model added is not a second alert.
        // `extension`: the owner alert goes out after the send, also when a guard changed the wording (night).
        return sentExtensionReply(text, lastExtension?.result) && !p.urgent ? { ...p, text, escalate: false, extension: true } : { ...p, text };
      };
      // A reply that leaks the model's reasoning ("Wait, the guest is asking...")
      // or holds two answers is never sent: Claude is called once more, and if
      // that reply leaks too, plan.leak makes deliverReply send nothing and
      // alert the owner with the guest's message.
      let usedRaw = aiReply; // the model reply the plan comes from (for bot_decisions)
      // The same one retry for a reply in the wrong language (replyGuards.js): English or
      // Georgian, as the guest's newest message decides.
      const { plan: modelPlan, retried, firstLeak, language: retriedLanguage } = await planWithLeakRetry(aiReply, toPlan, async (note = LEAK_RETRY_NOTE) => {
        if (note !== LEAK_RETRY_NOTE) console.warn(`whatsappBotWorker: language guard: the reply was not in ${/Georgian/.test(note) ? 'Georgian' : 'English'}, asking Claude again`);
        const retrySystem = buildCachedSystem(renderSystemPrompt(kb), `${guestContext}\n\n${modeContext}\n\n${note}`);
        const again = await askClaude(retrySystem);
        if (!again.ok) return null;
        console.log(`whatsappBotWorker: Claude usage, leak retry (${again.model}): ${again.usages.map(formatUsage).join(' | ')}`);
        usedRaw = stripTimeLabels(again.text);
        return usedRaw;
      }, { languageFor: (p) => replyLanguageProblem(p.text, combinedGuestText), languageNote: languageRetryNote });
      if (retriedLanguage) console.log(`whatsappBotWorker: language guard: ${modelPlan.leak ? 'still the wrong language, nothing will be sent' : 'the second reply is in the right language'}`);
      // One extra night ("next night", "one more night") the model did not check
      // (it asked for a date or only said it will check): checked here (extension.js).
      let onePlan = modelPlan;
      if (!lastExtension && !modelPlan.leak) {
        const lang = guestLanguage(combinedGuestText) === 'ka' ? 'ka' : 'en';
        const text = await oneNightFallbackText(modelPlan, combinedGuestText, lang, (input) => runTool(CHECK_EXTENSION_TOOL.name, input));
        if (text) {
          console.log('whatsappBotWorker: one extra night asked, checked in code (the model did not check it), for', phone);
          onePlan = { ...modelPlan, text, escalate: false, silent: false, extension: !!lastExtension && sentExtensionReply(text, lastExtension.result) };
        }
      }
      // Holding sentences, night wording, a video left unanswered (replyGuards.js).
      const guarded = guardReply(onePlan, {
        guestText: combinedGuestText,
        sent: recentNewestFirst.filter((m) => m.role === 'assistant').map((m) => ({ text: m.content, atMs: toJsDate(m.timestamp)?.getTime() || 0 })),
        guest: recentNewestFirst.filter((m) => m.role === 'user').map((m) => ({ text: m.content, atMs: toJsDate(m.timestamp)?.getTime() || 0 })),
        lastOwnerMs: Math.max(-Infinity, ...recentNewestFirst.filter((m) => m.role === 'owner').map((m) => toJsDate(m.timestamp)?.getTime() || 0)),
        nowMs: Date.now(),
        hasVideo: prepared.unanswered.some((m) => /\[video\]/i.test(String(m?.content || ''))),
        // "thanks" / "ok" / a thumbs up after a bot or host message gets no reply.
        afterReply: recentNewestFirst.some((m) => m.role === 'assistant' || m.role === 'owner'),
      });
      if (guarded.notes.length) console.log(`whatsappBotWorker: reply guards: ${guarded.notes.join('; ')}, for`, phone);
      // After a deal the host made in this chat: no price or extension offer of our own (ownerHandling.js).
      const planned = dealGuard(guarded.plan, { ownerDeal, lang: guestLanguage(combinedGuestText) === 'ka' ? 'ka' : 'en' });
      if (planned !== guarded.plan) console.log('whatsappBotWorker: the host made a deal in this chat: price or offer replaced by "we\'ll check", with an alert, for', phone);
      const extensionPlanned = !!planned.extension;
      // A guest who cannot get in, and emergencies (urgentWait.js): steps first,
      // without an alert; then one handover with the urgent alert, and at most 3
      // updates, one per 20 minutes. Fixed wording, no sentence twice.
      const botTexts = recentNewestFirst.filter((m) => m.role === 'assistant');
      const qr = needsQrCheck(planned, combinedGuestText, bookingRoom) ? await readQr() : null;
      const waited = applyWait(planned, {
        wait,
        nowMs: Date.now(),
        guestText: combinedGuestText,
        assistantTexts: botTexts.filter((m) => Date.now() - (toJsDate(m.timestamp)?.getTime() || 0) < SAID_WINDOW_MS).map((m) => m.content),
        ctx: {
          roomCode: bookingRoom,
          emergency: recentEmergency(waitState, Date.now()),
          lastUpdateAtMs: waitState?.wait?.lastUpdateAtMs || null,
          qrStale: !!qr?.stale,
          property: propertyForRoom(bookingRoom),
          arrivalDay: timing.arrivalDay,
          checkinOpen: timing.checkinOpen,
          formFilled: hasFilledForm,
          hostTexts: recentNewestFirst.filter((m) => m.role === 'owner' && Date.now() - (toJsDate(m.timestamp)?.getTime() || 0) < 24 * 3600 * 1000).map((m) => m.content),
          guestTexts: recentNewestFirst.filter((m) => m.role === 'user').map((m) => m.content),
          stayTexts: botTexts.map((m) => m.content),
        },
      });
      if (quiet) {
        // A new emergency: the owner hears it now; the guest gets the message at the end of the quiet time.
        if (waited.firstAlert) {
          const now = await pendingRef.get();
          const go = preSendDecision({ pendingExists: now.exists, pendingToken: now.data()?.batchToken, batchToken, muteAction: now.exists ? (await muteDecision()).action : undefined });
          if (go !== 'send') return res.sendStatus(200); // the owner answered, or the guest's newer message is on its way
          const alertOnly = { ...waited.plan, text: '', videoId: null };
          await deliverReply(alertOnly, { name: guestName, room: roomCode, guestText: combinedGuestText, mode: effectiveMode }, {
            log: console,
            preSendCheck: async () => 'send',
            writeAlert: (fields) => writeAlert(db, { phone, guestName, room: roomCode, message: combinedGuestText, mode: effectiveMode, ...fields }),
            notifyOwner: async (issue, opts) => {
              await Promise.all([config.ownerPhone && !opts?.pushOnly ? notifyOwner(config.ownerPhone, { guest: label, issue }) : null, opts?.push ? pushUrgent(opts) : null]);
            },
            finishPending: async () => {},
          });
          await waitRef.set({ wait: quietWait(waited, wait, Date.now()) }, { mergeFields: ['wait'] });
          console.log('whatsappBotWorker: urgent alert sent during the host quiet time, nothing sent to the guest, for', phone);
        }
        // An emergency keeps its flow; anything else is answered now only when our facts cover it, else left to the host (owner, 16 Dec).
        if (waited.firstAlert || waited.plan.urgent || waited.plan.step || waited.plan.waitUpdate || waited.action === 'defer') return await deferToMuteEnd();
        const handling = handlingGuard(waited.plan, { ownerTexts: ownerHandlingTexts, usedTool: toolLog.length > 0 });
        if (!handling.allowed) {
          console.log(`whatsappBotWorker: STOPPED — the host is handling this chat (${handling.reason}), nothing sent, for`, phone);
          await deletePendingIfTokenMatches(db, phone, batchToken);
          await recordSilent('owner_handling');
          return res.sendStatus(200);
        }
        console.log('whatsappBotWorker: the host is handling this chat, a fact answer goes out now, for', phone);
      }
      if (waited.action === 'defer' && !idSent) {
        // Too early for the next update: the batch is kept and answered when the
        // 20 minutes are over, unless the host replies first (that clears it).
        if (await markPending({ waitUpdateFor: batchToken })) {
          const inSeconds = Math.ceil((waited.dueMs - Date.now()) / 1000) + 2;
          console.log('whatsappBotWorker: DEFERRED — open urgent wait, next update to the guest in', inSeconds, 's for', phone);
          await enqueueBotWorker({ phone, batchToken, delaySeconds: inSeconds });
        }
        return res.sendStatus(200);
      }
      const plan = idSent ? askForUpload(waited.plan, combinedGuestText) : waited.plan;
      if (retried) console.error(`whatsappBotWorker: reply blocked (${firstLeak}), called Claude again: ${plan.leak ? `still leaked (${plan.leak}), nothing will be sent` : 'clean reply'}, for`, phone);
      if (plan.videoCapped) console.log('whatsappBotWorker: video/photos already sent twice in this conversation, not sending them again; escalating, for', phone);
      rec.set({
        tags: tagsFromPlan(plan),
        // The model's last reply as written (tags included), before anything was removed.
        modelReply: usedRaw,
        leakRetried: !!retried,
        leak: retried ? { first: firstLeak || null, final: plan.leak || null } : null,
      });

      const saveWait = async ({ wait: next, solved }) => {
        try {
          await waitRef.set({ wait: next }, { mergeFields: ['wait'] });
          if (solved) {
            await waitRef.update({ 'repeat.seenAtMs': Date.now() });
            console.log('whatsappBotWorker: the guest says the urgent problem is solved, repeats stopped, for', phone);
          }
        } catch (err) {
          console.error('whatsappBotWorker: could not save the urgent wait:', err.message || err);
        }
      };

      // CHANGE 7 — [SILENT]: the model asked to send nothing (host already
      // handled it, or the topic is explicitly out of scope). An angry-guest tag
      // still wins: it sends nothing either, but alerts the owner.
      if (plan.silent && !plan.angry) {
        console.log(`whatsappBotWorker: STOPPED — [SILENT] tag for ${phone}`);
        if (waited.solved) await saveWait(waited);
        await deletePendingIfTokenMatches(db, phone, batchToken);
        await recordSilent(plan.silentReason || 'silent_tag');
        return res.sendStatus(200);
      }

      // Send phase (replyDelivery.js). The final pre-send check runs before any
      // send AND before any owner alert, so a run replaced by a newer guest
      // message (or overtaken by the owner) never sends and never alerts twice.
      // `sent`: what actually reached the guest, for bot_decisions only.
      const sent = { text: null, mediaId: null };
      const { outcome } = await deliverReply(plan, {
        name: guestName,
        room: roomCode,
        guestText: combinedGuestText,
        mode: effectiveMode,
        ownerNote: live.ownerNote,
        stayLabel: stayLabel({ checkin: stayStart, checkout: stayEnd }),
      }, {
        log: console,
        // Small humanizer — short, after Claude, before send. Not the batching delay.
        humanize: () => sleep(1000 + Math.random() * 1000),
        // Final re-check, immediately before anything is sent. An owner echo that
        // landed during Claude would otherwise be missed (the echo handler also
        // deletes whatsapp_pending, a second signal). A changed batchToken means
        // the guest wrote again: the newer run answers everything in one reply.
        preSendCheck: async () => {
          const pendingNow = await pendingRef.get();
          return preSendDecision({
            pendingExists: pendingNow.exists,
            pendingToken: pendingNow.exists ? pendingNow.data().batchToken : undefined,
            batchToken,
            muteAction: pendingNow.exists ? (await muteDecision()).action : undefined,
          });
        },
        // A [VIDEO:id] tag's media (a video, or the bag storage photos) goes by
        // permanent link (videos.js), never by Meta media id (those expire).
        // Every link is checked first; all items must go out, else deliverReply
        // sends the text-only version instead.
        sendVideo: async (id) => {
          const media = mediaFor(id);
          if (!media) return { ok: false, code: 'unknown_media', reason: `no media with id ${id}` };
          if (!media.items.length) return { ok: false, code: 'not_configured', reason: `no permanent file is set for the ${media.label}` };
          for (const item of media.items) {
            const check = await checkMediaLink(item.link, item.type);
            if (!check.ok) return { ok: false, code: 'media_link', reason: check.reason };
          }
          for (const item of media.items) {
            const r = await sendWhatsAppChecked({ messaging_product: 'whatsapp', to: phone, type: item.type, [item.type]: { link: item.link } });
            if (!r.ok) return r;
          }
          sent.mediaId = id;
          return { ok: true };
        },
        sendText: async (body) => {
          const r = await sendWhatsAppChecked({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body } });
          if (r.ok) sent.text = body;
          return r;
        },
        // Stored only after a successful send. [VIDEO_SENT:id] (added by
        // deliverReply only if the video went out) lets a later call avoid
        // resending it. repliesToMs: newest guest message this reply answered —
        // see prepareClaudeHistory.
        storeAssistant: (content) => convoMessagesRef.add({
          role: 'assistant',
          content,
          timestamp: FieldValue.serverTimestamp(),
          repliesToMs: prepared.newestUnansweredMs,
        }),
        writeAlert: (fields) => writeAlert(db, {
          phone,
          guestName,
          room: roomCode,
          message: combinedGuestText,
          mode: effectiveMode,
          ...fields,
        }),
        // opts.push: also a push notification, side by side with WhatsApp.
        notifyOwner: async (issue, opts) => {
          await Promise.all([
            config.ownerPhone && !opts?.pushOnly ? notifyOwner(config.ownerPhone, { guest: label, issue }) : null,
            opts?.push ? pushUrgent(opts) : null,
          ]);
        },
        notifyOwnerThrottled: (key, issue, opts) => notifyOwnerThrottled(db, config.ownerPhone, key, { guest: label, issue }, opts?.push ? () => pushUrgent(opts) : null),
        finishPending: () => deletePendingIfTokenMatches(db, phone, batchToken),
      });

      // The urgent wait, for the next message. Solved: it ends, and so do the repeated pushes.
      if (waited.wait !== undefined && ['sent', 'escalated_only'].includes(outcome)) await saveWait(waited);

      const OUTCOME_LOG = {
        stopped_newer: 'STOPPED — newer guest message arrived while the reply was being generated; not sending, no alerts, the newer run will answer everything',
        stopped_owner: 'STOPPED — owner replied while reply was being generated (pre-send check)',
        angry_alerted: 'STOPPED — angry/complaint guest, urgent silent alert',
        escalated_only: 'STOPPED — reply had only internal tags; nothing sent, escalated to the owner',
        empty_reply: 'STOPPED — reply was empty after removing tags; nothing sent, owner alerted, pending batch kept',
        send_failed: 'STOPPED — Meta did not accept the reply; not stored, owner alerted, pending batch kept',
        sent: 'completed normally',
      };
      console.log(`whatsappBotWorker: ${OUTCOME_LOG[outcome] || outcome} for`, phone);

      // Extra nights (check_extension): once the reply reached the guest, the
      // owner gets WhatsApp + push with the nights. All free: the price and that
      // the guest was sent the link. Otherwise ("check with the host"): each
      // night's state and the reason, plus the escalation alert doc.
      // Manual mode: the one-night offer itself is no alert, the owner gets one push when the guest agrees.
      const offerBooking = guestMatch?.reservation || (lookup?.status === 'found' ? lookup : null);
      // Saved before the owner's alert, so a clear "yes" can start the extension. Not saved: the owner gets the usual alert.
      const offerSaved = extendMode(config) !== 'off' && outcome === 'sent' && !!lastExtension?.offer && isOfferText(sent.text)
        && await recordOffer(db, { phone, lang: sent.text.includes(lastExtension.result.replyGeorgian) ? 'ka' : 'en', guestName, reservation: offerBooking, offer: lastExtension.offer, nowMs: Date.now() })
          .catch((err) => { console.error('whatsappBotWorker: the one-night offer could not be saved:', err?.message || err); return false; });
      const extensionAlert = outcome === 'sent' && lastExtension && !(offerSaved && extendMode(config) === 'manual') && (extensionPlanned || sentExtensionReply(sent.text, lastExtension.result)) ? lastExtension.alert : null;
      if (extensionAlert) {
        const issue = extensionAlert.ok ? extensionAlert.issue : `${extensionAlert.issue} Guest wrote: ${combinedGuestText}`;
        if (!extensionAlert.ok) {
          await writeAlert(db, { reason: 'escalation', phone, guestName, room: roomCode, message: combinedGuestText, mode: effectiveMode });
        }
        await Promise.all([
          config.ownerPhone ? notifyOwner(config.ownerPhone, { guest: label, issue }) : null,
          pushToAdminDevices(extensionPush(extensionAlert, { guestName, roomCode: bookingRoom, phone })),
        ]);
        console.log(`whatsappBotWorker: stay extension alert sent to the owner (${extensionAlert.ok ? 'link sent' : 'check with the host'}) for`, phone);
      }
      await rec.record(decisionForDelivery(outcome, extensionAlert && !extensionAlert.ok ? { ...plan, escalate: true } : plan, sent));
      return res.sendStatus(200);
    } catch (err) {
      console.error('whatsappBotWorker error:', err);
      if (rec) await rec.record({ action: 'error', outcome: 'exception', silentReason: 'exception', errorType: String(err?.message || err).slice(0, 200) });
      return res.sendStatus(200); // clean completion so Cloud Tasks does not retry indefinitely
    }
  }
);

/** WhatsApp and push to the owner about one extension; pushOnly: just the push. { doc, issue, urgent, pushOnly }. */
async function alertExtension({ doc, issue, urgent = false, pushOnly = false, maxLength = 180 }) {
  const config = await getGlobalsConfig(getFirestore());
  const title = `${urgent ? 'URGENT: ' : ''}Stay extension: ${placeLabel(doc.roomCode)}`;
  await Promise.all([
    config.ownerPhone && !pushOnly ? notifyOwner(config.ownerPhone, { guest: ownerAlertGuest(doc.guestName, doc.roomCode), issue: `${urgent ? 'URGENT. ' : ''}${issue}` }) : null,
    pushToAdminDevices({ title, body: cleanParam(`${cleanParam(doc.guestName, 40, 'Guest')}: ${issue}`, maxLength, issue), url: `/checkin-admin?ext=${encodeURIComponent(doc.id)}`, tag: `wa-autoextend-${doc.id}` }),
  ]);
}

// The automatic one-night extension (stayExtensionRunner.js): every 2 minutes the
// open extensions take their next step. The only function with the MiniHotel
// login; it signs in only when an extension needs it.
exports.stayExtensionRunner = onSchedule(
  {
    schedule: 'every 2 minutes',
    region: 'europe-west1',
    maxInstances: 1,
    concurrency: 1, // never two runs at once
    timeoutSeconds: 300,
    memory: '256MiB',
    secrets: ['MINIHOTEL_EXTEND_HOTEL', 'MINIHOTEL_EXTEND_USER', 'MINIHOTEL_EXTEND_PASS', 'META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'],
  },
  async () => {
    const db = getFirestore();
    const col = db.collection(EXTENSIONS_COLLECTION);
    const cash = db.collection(CASH_COLLECTION);
    await runExtensions({
      cash: {
        create: (x) => db.runTransaction(async (tx) => {
          const record = newRecord((await tx.get(cash.doc(x.id))).data(), x, Date.now());
          if (record) tx.set(cash.doc(x.id), record);
        }),
        cancel: (x) => db.runTransaction(async (tx) => {
          const patch = cancelPatch((await tx.get(cash.doc(x.id))).data(), Date.now());
          if (patch) tx.update(cash.doc(x.id), patch);
        }),
      },
      now: () => Date.now(),
      log: console,
      config: () => getGlobalsConfig(db),
      active: async () => (await col.where('status', 'in', ACTIVE_EXTENSIONS).get()).docs.map((d) => ({ ...d.data(), id: d.id })),
      // Claims a step: only when the extension is still where this run found it.
      update: (id, from, patch) => db.runTransaction(async (tx) => {
        const ref = col.doc(id);
        const now = await tx.get(ref);
        if (!now.exists || now.data().status !== from) return false;
        tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp() });
        return true;
      }),
      booking: (x) => loadBooking(db, x),
      facts: (x) => loadFacts(db, x, (phone) => findCurrentGuestForm(db, phone, Date.now())),
      minihotel: () => createMiniHotel({ hotel: process.env.MINIHOTEL_EXTEND_HOTEL, user: process.env.MINIHOTEL_EXTEND_USER, pass: process.env.MINIHOTEL_EXTEND_PASS }),
      sendGuest: async (x, body) => {
        const r = await sendWhatsAppChecked({ messaging_product: 'whatsapp', to: x.phone, type: 'text', text: { body } });
        if (r.ok) await db.collection('whatsapp_conversations').doc(x.phone).collection('messages').add({ role: 'assistant', content: body, timestamp: FieldValue.serverTimestamp(), repliesToMs: x.agreedAtMs || null });
        return r;
      },
      alert: alertExtension,
      health: {
        get: async () => (await db.collection('globals').doc('stay_extension_health').get()).data() || null,
        set: (h) => db.collection('globals').doc('stay_extension_health').set(h),
      },
      alertLogin: async ({ issue }) => {
        const { ownerPhone } = await getGlobalsConfig(db);
        await Promise.all([
          ownerPhone ? notifyOwner(ownerPhone, { guest: 'MiniHotel', issue }) : null,
          pushToAdminDevices({ title: 'MiniHotel login for extensions', body: cleanParam(issue, 180, issue), url: '/checkin-admin?tab=extensions', tag: 'wa-autoextend-login' }),
        ]);
      },
    }).catch((err) => console.error('stayExtensionRunner:', err?.message || err)); // the cash messages below still go out
    // Cash to collect: runs whatever the switch says, the money is still due.
    await runCash({
      now: () => Date.now(),
      log: console,
      open: async () => (await cash.where('status', 'in', OPEN_CASH).get()).docs.map((d) => ({ ...d.data(), id: d.id })),
      claim: (id, seen, patch) => db.runTransaction(async (tx) => {
        const now = (await tx.get(cash.doc(id))).data();
        if (!now || now.status !== seen.status || now.statusAtMs !== seen.statusAtMs) return false;
        tx.update(cash.doc(id), patch);
        return true;
      }),
      // The last checkout of the guest's whole stay in that room.
      stayEnd: async (r) => {
        const room = await roomReservations(db, r.roomCode);
        const chain = stayChain(room.find((b) => b.reservationNumber === r.reservationNumber), room);
        return String(chain[chain.length - 1]?.checkout || '').slice(0, 10);
      },
      alert: async ({ record, kind, text, whatsapp }) => {
        const { ownerPhone } = await getGlobalsConfig(db);
        await Promise.all([
          whatsapp && ownerPhone ? notifyOwner(ownerPhone, { guest: ownerAlertGuest(record.guestFirstName, record.roomCode), issue: text }) : null,
          pushToAdminDevices({ title: `Cash: ${placeLabel(record.roomCode)}`, body: text, url: '/checkin-admin?tab=extensions', tag: `wa-cash-${kind}-${record.id}` }),
        ]);
      },
    });
  }
);

exports.roomReadyNotification = onDocumentWritten(
  {
    document: 'hk_status/{docId}',
    region: 'europe-west1',
    secrets: ['META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID'],
  },
  async (event) => {
    const before = event.data.before;
    const after  = event.data.after;

    // Only fire when done flips TO true
    if (!after.exists) return;
    if (after.data().done !== true) return;
    if (before.exists && before.data().done === true) return;

    const { roomCode, date } = after.data();
    if (!roomCode || !date) return;

    // No room-ready message for Orbeliani, VGL and XCV rooms (roomReadyDate.js).
    if (isRoomReadyExcluded(roomCode)) {
      console.log(`roomReadyNotification: skipped: no room-ready message for this property (${roomCode} / ${date})`);
      return;
    }

    // Emergency fix 2026-10-04: only for a Done on TODAY (Tbilisi). toggleHkDone also marks the next-arrival
    // day done, which messaged a guest arriving 6 days later.
    if (!isRoomReadyDateToday(date)) {
      console.log(`roomReadyNotification: skipped: future date (${roomCode} / ${date}, not today)`);
      return;
    }

    // Never from 15:00 on (owner, 30 Dec 2026): the guest may be inside already.
    if (!isBeforeRoomReadyCutoff()) {
      console.log(`roomReadyNotification: skipped: after 15:00 (${roomCode} / ${date})`);
      return;
    }

    const db = getFirestore();

    const snap = await db.collection('checkin_guests')
      .where('aptId', '==', roomCode)
      .where('arrivalDate', '==', date)
      .where('contactType', '==', 'wa')
      .limit(1)
      .get();

    if (snap.empty) {
      console.log(`roomReadyNotification: no WA guest for ${roomCode} / ${date}`);
      return;
    }

    const guest = snap.docs[0].data();
    const phone = normalizePhone(guest.contact);
    const name  = guest.name || 'Guest';
    const firstName = guestFirstName(name);
    const reservationNumber = baseReservationNumber(guest.matchedReservationId);

    if (!phone) {
      console.log(`roomReadyNotification: guest found but no phone for ${roomCode} / ${date}`);
      return;
    }

    if (reservationNumber && await alreadySentRoomReady(db, reservationNumber)) {
      console.log(`roomReadyNotification: already sent for reservation ${reservationNumber}`);
      return;
    }

    try {
      const data = await sendWhatsAppMessage({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: 'room_ready',
          language: { code: 'en' },
          components: [{
            type: 'body',
            parameters: [{ type: 'text', text: firstName }],
          }],
        },
      });

      if (data.messages) {
        const metaMessageId = data.messages[0]?.id || '';
        await writeRoomReadyRecord(db, {
          reservationNumber,
          guestName: name,
          phone,
          status: 'sent',
          metaMessageId,
        });
        console.log(`roomReadyNotification: sent for ${roomCode} / ${date} to ${phone} — id=${metaMessageId}`);
      } else {
        await writeRoomReadyRecord(db, {
          reservationNumber,
          guestName: name,
          phone,
          status: 'failed',
        });
        console.error(`roomReadyNotification: Meta error for ${phone} —`, JSON.stringify(data));
      }
    } catch (err) {
      await writeRoomReadyRecord(db, {
        reservationNumber,
        guestName: name,
        phone,
        status: 'failed',
      }).catch(() => {});
      console.error(`roomReadyNotification: fetch failed for ${phone}`, err);
    }
  }
);

// PART 3 — auto-summarize a guest's WhatsApp conversation after checkout.
// Fires on every reservations/{docId} write, including the MiniHotel sync's
// routine ~10-minute rewrites; runPostCheckoutSummary (summarizer.js) summarizes
// each checkout exactly once and never deletes any message.
exports.summarizeGuestConversation = onDocumentWritten(
  {
    document: 'reservations/{docId}',
    region: 'europe-west1',
    secrets: ['ANTHROPIC_API_KEY'],
  },
  async (event) => {
    const after = event.data?.after;
    if (!after || !after.exists) return;

    const reservation = after.data();
    const db = getFirestore();

    try {
      const result = await runPostCheckoutSummary({
        reservation,
        nowMs: Date.now(),
        store: createFirestoreSummaryStore(db, FieldValue),
        summarize: (conversationText) => callClaude({
          system: SUMMARY_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: conversationText }],
        }),
      });
      // Routine outcomes fire on every sync pass — only log the ones that did,
      // or tried to do, real work.
      if (!['not_checked_out', 'already_processed', 'no_wa_form', 'cancelled', 'no_reservation_number'].includes(result.outcome)) {
        console.log(`summarizeGuestConversation: reservation ${reservation.reservationNumber} ->`, JSON.stringify(result));
      }
    } catch (err) {
      console.error(`summarizeGuestConversation: failed for reservation ${reservation.reservationNumber}`, err);
    }
  }
);

// The MacBook helper could not reach MiniHotel without you (signed out, or the human check): tell your approved phones.
exports.macRunnerAlert = onDocumentWritten(
  { document: 'mac_runner/alert', region: 'europe-west1', secrets: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'] },
  async (event) => {
    const payload = signInAlert(event.data.before.data(), event.data.after.data());
    if (payload) await pushToAdminDevices(payload, { TTL: 3600 }, { urgent: true });
  },
);
