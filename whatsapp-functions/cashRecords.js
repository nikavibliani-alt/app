'use strict';

// Cash to collect after an automatic one-night extension (owner, 21 Dec 2026).
// One record per extension, in whatsapp_cash_records: firestore.rules closes
// every whatsapp_* collection to browsers, so only server code reads or writes it.
//
//   status  open -> found | not_found (the cleaner's tap) -> collected (the owner)
//           cancelled: the extension was undone, or the booking cancelled
//   statusBy / statusAtMs: who and when; history keeps every step.
//
// stayExtensionRunner creates the records and runs runCash every 2 minutes, which
// sends the messages. A cleaner's tap only has to change the status (see
// pipeline-functions/controllers/cashRecords.js); the push goes out from here.

const { noonMs } = require('./stayExtension');

const COLLECTION = 'whatsapp_cash_records';
const OPEN_STATUSES = ['open', 'found', 'not_found'];
const EVENING_AFTER_NOON_MS = 8 * 60 * 60 * 1000; // 20:00

const step = (status, by, atMs) => ({ status, by, atMs });

/** The record of one extension: { id, reservationNumber, roomCode, guestName, newCheckout, price }. */
function cashRecordFor(x, nowMs) {
  return {
    extensionId: x.id,
    reservationNumber: x.reservationNumber,
    roomCode: x.roomCode,
    guestFirstName: String(x.guestName || '').trim().split(/\s+/)[0] || 'Guest',
    checkout: x.newCheckout,
    amount: x.price,
    currency: 'GEL',
    status: 'open',
    statusBy: 'bot',
    statusAtMs: nowMs,
    createdAtMs: nowMs,
    history: [step('open', 'bot', nowMs)],
  };
}

/** The record to write: none when it is there already; a new one when the night is extended again after an undo. */
const newRecord = (existing, x, nowMs) => (existing && existing.status !== 'cancelled' ? null : cashRecordFor(x, nowMs));

/** What closes the record of an undone extension; null when there is nothing to close. */
function cancelPatch(record, nowMs) {
  if (!record || !OPEN_STATUSES.includes(record.status)) return null;
  return { status: 'cancelled', statusBy: 'bot', statusAtMs: nowMs, history: [...(record.history || []), step('cancelled', 'bot', nowMs)] };
}

/**
 * The messages that are due. `d`: { now, log, open() -> records, claim(id, seen,
 * patch) -> false when the record changed since it was read, cancelled(record) ->
 * the whole booking is cancelled, stayEnd(record) ->
 * the guest's last checkout day, alert({ record, kind, text, whatsapp }) }. Each
 * message is claimed before it is sent, so it never goes out twice.
 */
async function runCash(d) {
  for (const r of await d.open()) {
    try {
      await cashStep(r, d);
    } catch (err) {
      d.log.error(`cash record ${r.id} (${r.status}): ${err?.message || err}`);
    }
  }
}

async function cashStep(r, d) {
  const now = d.now();
  const say = async (field, value, message) => { if (await d.claim(r.id, r, { [field]: value })) await d.alert({ record: r, ...message }); };

  if (r.status !== 'open') {
    if (r.tapSentAtMs === r.statusAtMs) return;
    const text = r.status === 'found' ? `${r.roomCode}: cleaner found ${r.amount} ${r.currency}` : `${r.roomCode}: cleaner did NOT find the cash`;
    await say('tapSentAtMs', r.statusAtMs, { kind: 'tap', text, whatsapp: false });
    return;
  }

  const noon = noonMs(r.checkout);
  const evening = noon + EVENING_AFTER_NOON_MS;
  const due = now >= evening ? !r.eveningSentAtMs : now >= noon && !r.noonSentAtMs;
  if (!due) return;
  // A cancelled booking owes nothing: no reminder, and the record is closed.
  if (await d.cancelled(r)) { await d.claim(r.id, r, cancelPatch(r, now)); return; }
  // The guest stayed even longer: the cash is due on the new last day.
  const end = await d.stayEnd(r);
  if (end && end > r.checkout) { await d.claim(r.id, r, { checkout: end }); return; }
  if (now >= evening) await say('eveningSentAtMs', now, { kind: 'evening', text: `${r.roomCode}: ${r.amount} ${r.currency} cash is still open. Tap Collected when you have it.`, whatsapp: false });
  else await say('noonSentAtMs', now, { kind: 'noon', text: `${r.roomCode} checked out, ${r.amount} ${r.currency} cash should be in the apartment.`, whatsapp: true });
}

module.exports = { COLLECTION, OPEN_STATUSES, cashRecordFor, newRecord, cancelPatch, runCash };
