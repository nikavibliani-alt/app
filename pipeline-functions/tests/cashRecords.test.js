'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runCashAction, setCashStatus, COLLECTION, CASH_ACTIONS } = require('../controllers/cashRecords');
const bot = require('../../whatsapp-functions/cashRecords');

const rec = (over = {}) => ({ reservationNumber: '009000001', roomCode: '6-4', guestFirstName: 'Anna', checkout: '2027-12-16', amount: 170, currency: 'GEL', status: 'open', statusBy: 'bot', statusAtMs: 1, createdAtMs: 1, history: [{ status: 'open', by: 'bot', atMs: 1 }], ...over });
function world(docs) {
  const w = { docs, logs: [] };
  w.ctx = {
    now: () => 100,
    listOpen: async () => Object.entries(docs).filter(([, r]) => ['open', 'found', 'not_found'].includes(r.status)).map(([id, r]) => ({ id, ...r })),
    change: async (id, fn) => { const patch = fn(docs[id] || null); if (patch) Object.assign(docs[id], patch); return !!patch; },
    logRun: async (l) => { w.logs.push(l); },
  };
  return w;
}

test('cash_list: open cash only, oldest checkout first, no booking number', async () => {
  const w = world({ a: rec({ checkout: '2027-12-18' }), b: rec({ status: 'found', statusBy: 'Cleaner' }), c: rec({ status: 'collected' }), d: rec({ status: 'cancelled' }) });
  const r = await runCashAction(w.ctx, { actionType: 'cash_list' });
  assert.deepEqual(r.data.records.map((x) => x.id), ['b', 'a']);
  assert.deepEqual(r.data.records[0], { id: 'b', roomCode: '6-4', guestFirstName: 'Anna', checkout: '2027-12-16', amount: 170, currency: 'GEL', status: 'found', statusBy: 'Cleaner', statusAtMs: 1 });
  assert.equal(w.logs.length, 0);
});

test('cash_collected: who and when are kept; a second tap or an unknown record changes nothing', async () => {
  const w = world({ a: rec({ status: 'not_found', statusBy: 'Cleaner' }) });
  assert.equal((await runCashAction(w.ctx, { actionType: 'cash_collected', payload: { id: 'a' } })).ok, true);
  assert.deepEqual([w.docs.a.status, w.docs.a.statusBy, w.docs.a.statusAtMs], ['collected', 'owner', 100]);
  assert.deepEqual(w.docs.a.history.at(-1), { status: 'collected', by: 'owner', atMs: 100 });
  assert.equal((await runCashAction(w.ctx, { actionType: 'cash_collected', payload: { id: 'a' } })).ok, false);
  assert.equal((await runCashAction(w.ctx, { actionType: 'cash_collected', payload: { id: 'zz' } })).ok, false);
  assert.equal((await runCashAction(w.ctx, { actionType: 'cash_collected', payload: {} })).ok, false);
  assert.doesNotMatch(JSON.stringify(w.logs), /Anna/);
});

test('setCashStatus, for the cleaner page: found / not found only while the cash is open, and only in the cleaner\'s rooms', async () => {
  const w = world({ a: rec(), b: rec({ status: 'collected' }) });
  const tap = (id, status, allowed = () => true) => setCashStatus(w.ctx, { id, status, by: 'Cleaner', allowed });
  assert.equal(await tap('a', 'found'), true);
  assert.equal(w.docs.a.statusBy, 'Cleaner');
  assert.equal(await tap('a', 'found'), false, 'the same tap twice is one tap');
  assert.equal(await tap('a', 'not_found'), true, 'a wrong tap can be corrected');
  assert.equal(await tap('b', 'found'), false);
  assert.equal(await tap('a', 'found', (r) => r.roomCode === '7-1'), false);
  await assert.rejects(tap('a', 'open'));
});

test('the bot and the pages mean the same records, and no browser can open them', () => {
  assert.equal(COLLECTION, bot.COLLECTION);
  const rules = fs.readFileSync(path.join(__dirname, '../../firestore.rules'), 'utf8');
  assert.match(rules, /c\.matches\('whatsapp_\.\*'\)/);
  assert.match(rules, /isOwner\(\) && !serverOnly\(col\)/);
  assert.ok(CASH_ACTIONS.has('cash_list') && CASH_ACTIONS.has('cash_collected'));
});
