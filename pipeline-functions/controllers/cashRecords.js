'use strict';
/**
 * Cash records of the automatic one-night extensions, for the pages. The bot makes them and sends the messages
 * (whatsapp-functions/cashRecords.js); browsers can't open the collection, so:
 *   the admin page asks adminAction: cash_list, cash_collected (runCashAction)
 *   the cleaner page asks staffData, which calls setCashStatus for "Found" / "Not found"
 * Only the status is changed here: the push to the owner goes out from the bot's runner within 2 minutes.
 */

const COLLECTION = 'whatsapp_cash_records';
const OPEN_STATUSES = ['open', 'found', 'not_found'];
const CASH_ACTIONS = new Set(['cash_list', 'cash_collected']);
const SHOWN = ['roomCode', 'guestFirstName', 'checkout', 'amount', 'currency', 'status', 'statusBy', 'statusAtMs'];

const shown = ({ id, ...r }) => ({ id, ...Object.fromEntries(SHOWN.map(k => [k, r[k] ?? null])) });

/** Every record whose cash is not collected yet, oldest checkout first. */
async function listOpenCash(ctx) {
  return (await ctx.listOpen()).map(shown).sort((a, b) => String(a.checkout).localeCompare(String(b.checkout)));
}

/** The patch for a new status, or null when it must not change (already so, collected, cancelled, unknown). */
function statusPatch(record, status, by, atMs) {
  if (!record || !OPEN_STATUSES.includes(record.status) || record.status === status) return null;
  return { status, statusBy: by, statusAtMs: atMs, history: [...(record.history || []), { status, by, atMs }] };
}

/**
 * The cleaner's tap. status: 'found' | 'not_found'; by: the cleaner's name; allowed(record): is it one of their rooms.
 * True when it was changed.
 */
async function setCashStatus(ctx, { id, status, by, allowed }) {
  if (!['found', 'not_found'].includes(status)) throw new Error('status must be found or not_found');
  return ctx.change(id, record => (record && allowed(record) ? statusPatch(record, status, by, ctx.now()) : null));
}

/** The admin page's two actions (the caller has checked that it is the owner). */
async function runCashAction(ctx, { actionType, payload = {} }) {
  if (actionType === 'cash_list') return { ok: true, errorCode: 'OK', message: 'ok', data: { records: await listOpenCash(ctx) } };
  const id = typeof payload.id === 'string' ? payload.id : '';
  const changed = !!id && !id.includes('/') && await ctx.change(id, record => statusPatch(record, 'collected', 'owner', ctx.now()));
  await ctx.logRun({ controller: 'CashRecords', action: actionType, status: changed ? 'ok' : 'warn', message: changed ? 'Cash collected' : 'No open cash record', input: { id } });
  return changed ? { ok: true, errorCode: 'OK', message: 'Collected' } : { ok: false, errorCode: 'NOT_OPEN', message: 'This cash is not open any more' };
}

/** The database side: { now, listOpen, change(id, record => patch | null) -> changed, logRun }. */
function buildLiveCtx(logRun) {
  const { getFirestore } = require('firebase-admin/firestore');
  const db = getFirestore();
  const col = db.collection(COLLECTION);
  return {
    now: () => Date.now(),
    listOpen: async () => (await col.where('status', 'in', OPEN_STATUSES).get()).docs.map(d => ({ id: d.id, ...d.data() })),
    change: (id, make) => db.runTransaction(async tx => {
      const snap = await tx.get(col.doc(id));
      const patch = make(snap.exists ? snap.data() : null);
      if (patch) tx.update(col.doc(id), patch);
      return !!patch;
    }),
    logRun: logRun || (async () => {}),
  };
}

module.exports = { COLLECTION, CASH_ACTIONS, listOpenCash, setCashStatus, runCashAction, buildLiveCtx };
