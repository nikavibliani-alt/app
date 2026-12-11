'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateGuestToken, buildGuestLink, isLikelyGuestToken } = require('../lib/guest-token');
const { runGuestRegister } = require('../controllers/guestRegister');
const proofLib = require('../lib/guest-proof');
const M = require('../lib/guest-match');

const SECRET = 'test-secret';
/** a find-step proof covering every booking in the ctx (what a real search of that booking would hand out) */
const proofFor = (ctx, byName = true) => proofLib.sign(SECRET, { byName, bases: [...ctx.reservations].map(([id, r]) => M.reservationBaseNum(String(r.reservationNumber || id))) });

test('generateGuestToken is 32 hex chars', () => {
  const t = generateGuestToken();
  assert.match(t, /^[a-f0-9]{32}$/);
});

test('buildGuestLink encodes token', () => {
  const url = buildGuestLink('https://app.example/checkin-guest-sandbox-2.html', 'abc123');
  assert.equal(url, 'https://app.example/checkin-guest-sandbox-2.html?g=abc123');
});

test('isLikelyGuestToken rejects room_date ids', () => {
  assert.equal(isLikelyGuestToken('6-1_2026-09-01'), false);
  assert.equal(isLikelyGuestToken('a'.repeat(32)), true);
});

function makeCtx(initial = {}) {
  const reservations = new Map(Object.entries(initial.reservations || {}));
  const guests = new Map();
  const logs = [];
  const unlockCalls = [];
  const counters = new Map();

  return {
    reservations,
    guests,
    logs,
    unlockCalls,
    getReservation: async (id) => {
      const r = reservations.get(id);
      return r ? { id, ...r } : null;
    },
    findReservationByNumber: async (num) => {
      for (const [id, r] of reservations) {
        if (r.reservationNumber === num && (r.status || '') !== 'CANCELLED') return { id, ...r };
      }
      return null;
    },
    findPrimaryGuestForReservation: async () => null,
    getGuest: async (id) => guests.get(id) || null,
    saveGuest: async (id, data, opts) => {
      const prev = guests.get(id) || {};
      guests.set(id, opts.mergeOnly ? { ...prev, ...data } : { ...prev, ...data });
    },
    runGuestUnlock: async (p) => {
      unlockCalls.push(p);
      return { ok: true };
    },
    logRun: async (e) => logs.push(e),
    listReservationsByNumberPrefix: async (base) => [...reservations].map(([id, r]) => ({ id, ...r })).filter((r) => M.reservationBaseNum(String(r.reservationNumber || r.id)) === base),
    today: () => '2026-09-02',
    guard: async (keys, change) => { const out = change(keys.map((k) => counters.get(k) || [])); keys.forEach((k, i) => counters.set(k, out.lists[i])); return out.value; },
    verifyProof: (t) => proofLib.verify(SECRET, t),
  };
}

test('register_primary creates guestToken doc with room from reservation', async () => {
  const ctx = makeCtx({
    reservations: {
      res1: {
        roomCode: '6-3',
        checkin: '2026-09-01',
        checkout: '2026-09-05',
        reservationNumber: 'R100',
        status: 'CONFIRMED',
      },
    },
  });

  const result = await runGuestRegister(ctx, {
    proof: proofFor(ctx),
    mode: 'register_primary',
    reservationId: 'res1',
    guestLinkBase: 'https://example.com/guest.html',
    profile: {
      name: 'Anna Test',
      passportUrl: 'passport_uploads/aaaaaaaa-test/bbbbbbbb-test',
      arrivalDate: '2026-09-01',
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.aptId, '6-3');
  assert.ok(isLikelyGuestToken(result.data.guestToken));
  assert.match(result.data.guestLink, /\?g=/);
  const saved = ctx.guests.get(result.data.guestToken);
  assert.equal(saved.aptId, '6-3');
  assert.equal(saved.matchedReservationId, 'res1');
  assert.equal(saved.companionGuest, false);
  assert.equal(ctx.unlockCalls.length, 1);
});

test('register_primary reuses existing token for same reservation', async () => {
  const ctx = makeCtx({
    reservations: {
      res1: { roomCode: '6-1', checkin: '2026-09-01', checkout: '2026-09-03', status: 'CONFIRMED' },
    },
  });
  ctx.findPrimaryGuestForReservation = async () => ({
    id: 'a'.repeat(32),
    passportUrl: 'x',
  });

  const result = await runGuestRegister(ctx, {
    proof: proofFor(ctx),
    reservationId: 'res1',
    profile: { name: 'Bob', passportUrl: 'passport_uploads/aaaaaaaa-test/bbbbbbbb-test', arrivalDate: '2026-09-01' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.guestToken, 'a'.repeat(32));
});

test('register_primary without passport is accepted for an Airbnb booking', async () => {
  const ctx = makeCtx({
    reservations: { resA: { roomCode: '6-2', checkin: '2026-09-01', checkout: '2026-09-04', reservationNumber: 'R300', status: 'OK2', source: 'airbnb' } },
  });
  const result = await runGuestRegister(ctx, {
    proof: proofFor(ctx),
    mode: 'register_primary', reservationId: 'resA',
    profile: { name: 'A Guest', passportSkipped: true, skipReason: 'airbnb', arrivalDate: '2026-09-01' },
  });
  assert.equal(result.ok, true);
  const saved = ctx.guests.get(result.data.guestToken);
  assert.equal(saved.passportSkipped, true);
  assert.equal(saved.skipReason, 'airbnb');
  assert.equal(saved.passportUrl, '');
  assert.equal(saved.isPrimaryGuest, true);
});

test('register_primary without passport is still rejected for Booking.com', async () => {
  const ctx = makeCtx({
    reservations: { resB: { roomCode: '6-2', checkin: '2026-09-01', checkout: '2026-09-04', reservationNumber: 'R301', status: 'OK2', source: 'booking' } },
  });
  const result = await runGuestRegister(ctx, { proof: proofFor(ctx), mode: 'register_primary', reservationId: 'resB', profile: { name: 'B Guest' } });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'BAD_REQUEST');
});

test('register_primary fails without passport', async () => {
  const ctx = makeCtx({
    reservations: { res1: { roomCode: '6-1', status: 'CONFIRMED' } },
  });
  const result = await runGuestRegister(ctx, {
    proof: proofFor(ctx),
    reservationId: 'res1',
    profile: { name: 'X' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'BAD_REQUEST');
});

test('register_companion uses a random token doc id (not room_date)', async () => {
  const ctx = makeCtx({
    reservations: {
      res1: {
        roomCode: '6-2',
        checkin: '2026-09-01',
        checkout: '2026-09-04',
        reservationNumber: 'R200',
        status: 'CONFIRMED',
      },
    },
  });

  const result = await runGuestRegister(ctx, {
    proof: proofFor(ctx),
    mode: 'register_companion',
    reservationId: 'res1',
    profile: { name: 'Companion', arrivalDate: '2026-09-01' },
  });

  assert.equal(result.ok, true);
  assert.match(result.data.guestToken, /^[a-f0-9]{32}$/);
  assert.notEqual(result.data.guestToken, '6-2_2026-09-01');
  assert.equal(ctx.guests.get(result.data.guestToken).companionGuest, true);
  assert.equal(ctx.guests.get(result.data.guestToken).aptId, '6-2');
});

const REG = { mode: 'register_primary', reservationId: 'res1', profile: { name: 'X', passportUrl: 'passport_uploads/aaaaaaaa-test/bbbbbbbb-test' } };
const mk = () => makeCtx({ reservations: {
  res1: { roomCode: '6-1', reservationNumber: '007004961_001', status: 'CONFIRMED', checkout: '2026-09-09' },
  res2: { roomCode: '6-2', reservationNumber: '009999999_001', status: 'CONFIRMED' },
} });

test('register_primary refuses a request with no proof', async () => {
  const ctx = mk();
  const r = await runGuestRegister(ctx, REG);
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'FORBIDDEN');
  assert.equal(ctx.guests.size, 0);
});

test('register_primary refuses a forged or expired proof', async () => {
  const ctx = mk();
  const forged = proofLib.sign('other-secret', { bases: ['007004961'] });
  assert.equal((await runGuestRegister(ctx, { ...REG, proof: forged })).errorCode, 'FORBIDDEN');
  const old = proofLib.sign(SECRET, { bases: ['007004961'] }, Date.now() - 3 * 3600 * 1000);
  assert.equal((await runGuestRegister(ctx, { ...REG, proof: old })).errorCode, 'FORBIDDEN');
  assert.equal(ctx.guests.size, 0);
});

test('register_primary refuses a proof for a different booking', async () => {
  const ctx = mk();
  const other = proofLib.sign(SECRET, { bases: ['009999999'] });
  const r = await runGuestRegister(ctx, { ...REG, proof: other });
  assert.equal(r.errorCode, 'FORBIDDEN');
  assert.equal(ctx.guests.size, 0);
});

test('register_primary accepts a proof that covers the booking', async () => {
  const ctx = mk();
  const r = await runGuestRegister(ctx, { ...REG, proof: proofLib.sign(SECRET, { bases: ['007004961'] }) });
  assert.equal(r.ok, true);
});

test('register_primary fails closed when the server has no proof checker', async () => {
  const ctx = mk();
  delete ctx.verifyProof;
  const r = await runGuestRegister(ctx, { ...REG, proof: proofLib.sign(SECRET, { bases: ['007004961'] }) });
  assert.equal(r.errorCode, 'FORBIDDEN');
});

test('register_companion needs a proof for that booking', async () => {
  const ctx = mk();
  const p = { mode: 'register_companion', reservationId: 'res1', profile: { name: 'C' } };
  assert.equal((await runGuestRegister(ctx, p)).errorCode, 'FORBIDDEN');
  assert.equal((await runGuestRegister(ctx, { ...p, proof: proofLib.sign(SECRET, { bases: ['009999999'] }) })).errorCode, 'FORBIDDEN');
  assert.equal(ctx.guests.size, 0);
  assert.equal((await runGuestRegister(ctx, { ...p, proof: proofLib.sign(SECRET, { bases: ['007004961'] }) })).ok, true);
});

test('a guest cannot set the passport approval flags (admin only)', async () => {
  const ctx = mk();
  const pf = proofLib.sign(SECRET, { bases: ['007004961'] });
  const created = await runGuestRegister(ctx, { ...REG, proof: pf, profile: { ...REG.profile, passportScanResult: { overrideByAdmin: true, valid: true } } });
  assert.deepEqual(ctx.guests.get(created.data.guestToken).passportScanResult, {});
  await runGuestRegister(ctx, { mode: 'update_profile', guestToken: created.data.guestToken, profile: {}, passportScanResult: { overrideByAdmin: true } });
  assert.deepEqual(ctx.guests.get(created.data.guestToken).passportScanResult, {});
});

test('update_profile still works with only the secret guest token', async () => {
  const ctx = mk();
  const created = await runGuestRegister(ctx, { ...REG, proof: proofLib.sign(SECRET, { bases: ['007004961'] }) });
  const r = await runGuestRegister(ctx, { mode: 'update_profile', guestToken: created.data.guestToken, profile: { name: 'New Name' } });
  assert.equal(r.ok, true);
});

// ------------------------------------------------------------------ who may open or change an existing record

const BOOKING = { res1: { roomCode: '6-1', checkin: '2026-09-01', checkout: '2026-09-03', reservationNumber: 'R100', status: 'CONFIRMED' } };
const OLD = 'a'.repeat(32);
const PROFILE = { name: 'Bob', passportUrl: 'passport_uploads/aaaaaaaa-test/bbbbbbbb-test', arrivalDate: '2026-09-01' };
const withRecord = () => {
  const ctx = makeCtx({ reservations: BOOKING });
  ctx.guests.set(OLD, { name: 'Real Guest', matchedReservationId: 'res1' });
  ctx.findPrimaryGuestForReservation = async () => ({ id: OLD, passportUrl: 'x' });
  return ctx;
};

test('a search by booking number alone cannot open or overwrite a registration that exists', async () => {
  const ctx = withRecord();
  const r = await runGuestRegister(ctx, { proof: proofFor(ctx, false), reservationId: 'res1', profile: PROFILE });
  assert.deepEqual([r.ok, r.errorCode], [false, 'ALREADY_REGISTERED']);
  assert.ok(!JSON.stringify(r).includes(OLD));
  assert.equal(ctx.guests.get(OLD).name, 'Real Guest');
});

test('a search by booking number may register a booking nobody has registered yet', async () => {
  const ctx = makeCtx({ reservations: BOOKING });
  const r = await runGuestRegister(ctx, { proof: proofFor(ctx, false), reservationId: 'res1', profile: PROFILE });
  assert.equal(r.ok, true);
});

test('the caller never chooses which record is written', async () => {
  const ctx = makeCtx({ reservations: BOOKING });
  const chosen = 'c'.repeat(32);
  const r = await runGuestRegister(ctx, { proof: proofFor(ctx), reservationId: 'res1', guestToken: chosen, profile: PROFILE });
  assert.notEqual(r.data.guestToken, chosen);
  assert.equal(ctx.guests.has(chosen), false);
});

test('a companion is linked to the booking\'s own primary guest, whatever the caller says', async () => {
  const ctx = withRecord();
  const r = await runGuestRegister(ctx, { mode: 'register_companion', proof: proofFor(ctx, false), reservationId: 'res1', primaryGuestId: 'c'.repeat(32), profile: PROFILE });
  assert.equal(r.ok, true);
  assert.equal(ctx.guests.get(r.data.guestToken).primaryGuestId, OLD);
});

test('registration is limited per visitor, and refused when the limit cannot be checked', async () => {
  const ctx = makeCtx({ reservations: BOOKING });
  const send = (c) => runGuestRegister(c, { proof: proofFor(c), reservationId: 'res1', profile: PROFILE }, { ip: '9.9.9.9' });
  let last;
  for (let i = 0; i < 14; i++) last = await send(ctx);
  assert.equal(last.errorCode, 'RATE_LIMITED');
  const broken = makeCtx({ reservations: BOOKING });
  broken.guard = async () => { throw new Error('database busy'); };
  assert.equal((await send(broken)).errorCode, 'RATE_LIMITED');
  assert.equal(broken.guests.size, 0);
});

test('update_profile works only during a current or coming stay and never moves its dates', async () => {
  const ctx = withRecord();
  const update = (id, extra) => runGuestRegister(ctx, { mode: 'update_profile', guestToken: id, profile: { contact: '+000', ...extra } });
  assert.equal((await update(OLD, { checkoutDate: '2099-01-01', arrivalDate: '2020-01-01' })).ok, true);
  assert.deepEqual([ctx.guests.get(OLD).contact, ctx.guests.get(OLD).checkoutDate, ctx.guests.get(OLD).arrivalDate], ['+000', undefined, undefined]);
  ctx.today = () => '2026-09-10';   // after check-out
  assert.equal((await update(OLD)).errorCode, 'STAY_OVER');
  ctx.guests.set('6-1_2026-09-01', { matchedReservationId: 'res1' });
  assert.equal((await update('6-1_2026-09-01')).ok, false);   // old guessable ids are not accepted
});
