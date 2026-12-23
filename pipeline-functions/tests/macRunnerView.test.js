'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../shared/mac-runner.js');
// Tbilisi is UTC+4: 08:00 UTC is 12:00 there.
const NOW = new Date('2027-12-23T08:00:00Z');
const ago = (min) => new Date(NOW.getTime() - min * 60000);
const stamp = (d) => ({ toMillis: () => d.getTime() });
const online = (over = {}) => ({ heartbeatAt: stamp(ago(0.3)), addonSeen: true, signedIn: 'yes', ...over });
const view = async (status, control) => (await load()).macView(status, control, NOW);

test('a running Mac that is signed in', async () => {
  const v = await view(online(), { auto: true });
  assert.deepEqual(v.mac, { online: true, text: 'Mac online', tone: 'green' });
  assert.equal(v.signIn.text, 'Signed in to MiniHotel');
  assert.equal(v.signIn.tone, 'green');
  assert.equal(v.auto, true);
  assert.equal(v.note, '');
});

test('a Mac that stopped reporting is offline since that time', async () => {
  const v = await view(online({ heartbeatAt: stamp(ago(45)) }), {});
  assert.equal(v.mac.online, false);
  assert.equal(v.mac.text, 'Mac offline since 11:15 - bookings not syncing');
  assert.equal(v.mac.tone, 'red');
  assert.equal(v.signIn.text, 'Sign-in unknown while the Mac is offline');
});

test('offline since another day shows the day', async () => {
  const v = await view(online({ heartbeatAt: stamp(ago(60 * 24)) }), {});
  assert.equal(v.mac.text, 'Mac offline since 22 Dec, 12:00 - bookings not syncing');
});

test('a helper that never ran', async () => {
  const v = await view(undefined, undefined);
  assert.equal(v.mac.text, 'Mac offline - bookings not syncing');
  assert.equal(v.auto, false);
  assert.deepEqual(v.runs, []);
});

test('each sign-in problem says what to do', async () => {
  const s = async (over) => (await view(online(over), {})).signIn;
  assert.equal((await s({ signedIn: 'needs', needsReason: 'signed out' })).text, 'Needs sign-in');
  assert.equal((await s({ signedIn: 'needs', needsReason: 'human check' })).text, 'Needs sign-in: MiniHotel shows the human check');
  assert.match((await s({ signedIn: 'needs' })).help, /sign in/);
  assert.equal((await s({ signedIn: 'notab' })).text, 'MiniHotel is not open in Chrome');
  assert.equal((await s({ signedIn: 'nochrome' })).text, 'Chrome is not answering');
  assert.equal((await s({ addonSeen: false })).text, 'Chrome is not answering');
  assert.equal((await s({ signedIn: 'unreachable' })).text, 'MiniHotel could not be reached');
  assert.equal((await s({ signedIn: 'unknown' })).text, 'Checking the sign-in');
});

test('a press while nothing runs is starting; during a run it waits', async () => {
  const control = { runRequestedAt: stamp(ago(0.1)) };
  assert.equal((await view(online(), control)).note, 'Starting.');
  const busy = online({ running: { what: 'sync', since: stamp(ago(2)) } });
  assert.equal((await view(busy, control)).note, 'Running now. Your next run waits for this one to finish.');
  assert.equal((await view(busy, {})).note, 'Running now.');
  const done = online({ handledRequestAt: stamp(ago(0.1)) });
  assert.equal((await view(done, control)).note, '');
});

test('a press while the Mac is offline says how long it is kept', async () => {
  const off = online({ heartbeatAt: stamp(ago(45)) });
  assert.equal((await view(off, { runRequestedAt: stamp(ago(10)) })).note, 'Waiting for the Mac. It runs only if the Mac is back by 12:20.');
  assert.equal((await view(off, { runRequestedAt: stamp(ago(40)) })).note, 'Your press at 11:20 was not run: the Mac was offline.');
});

test('the results, newest first, with plain words for list differences', async () => {
  const v = await view(online({
    lastRun: { at: stamp(ago(90)), ok: true, summary: '2 new bookings, 15 prices changed.', differences: [] },
    lastAuto: { at: stamp(ago(5)), ok: false, summary: "No booking changes. Cleaners' list: 2 differences.",
      differences: ['2027-12-24 0-1 checkout', '2027-12-25 6-2 same guest'] },
    lastPrices: { at: stamp(ago(180)), ok: true, summary: '4 prices changed.' },
  }), {});
  assert.deepEqual(v.runs.map((r) => [r.title, r.when, r.tone]), [
    ['Last automatic check', '11:55', 'amber'], ['Last run from your button', '10:30', 'green'], ['Last price run', '09:00', 'green'],
  ]);
  assert.equal(v.runs[1].text, '2 new bookings, 15 prices changed.');
  assert.deepEqual(v.runs[0].differences, ['24 Dec, room 0-1: checkout', '25 Dec, room 6-2: same guest staying on']);
});
