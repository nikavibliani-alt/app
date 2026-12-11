'use strict';
// Sign-ins: a new device and every refused attempt reach the owner's phone.
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../controllers/adminSignIns');
const { ADMIN_EMAILS } = require('../lib/adminAccess');
const { INBOX_USERS } = require('../lib/inboxAccess');
const { entryFor } = require('../lib/signins');
const { countryOf } = require('../lib/country');

const google = email => ({ token: { email, email_verified: true, firebase: { sign_in_provider: 'google.com' } } });
const OWNER = google(ADMIN_EMAILS[0]);
const STRANGER = google('stranger@example.com');
const COLLEAGUE = google(INBOX_USERS.map(u => u.email || u).find(e => !ADMIN_EMAILS.includes(e)));
const req = (auth, over = {}) => ({ auth, data: { device: 'device-aaaaaaaa', page: 'admin', ...over.data }, rawRequest: { headers: { 'x-forwarded-for': over.ip || '8.8.8.8', 'user-agent': 'test-client' } } });

function fakeCtx() {
  const lines = [];
  const pushes = [];
  const ctx = {
    lines, pushes, at: 1_000_000_000_000,
    now: () => ctx.at,
    entry: entryFor,
    limited: async () => false,
    add: async line => { lines.push(line); await S.runAdminSignInAlert(ctx, line); },
    byDevice: async d => lines.filter(r => r.device === d),
    recent: async max => [...lines].reverse().slice(0, max),
    since: async ms => lines.filter(r => r.ms >= ms),
    push: async p => { pushes.push(p); },
  };
  return ctx;
}

test('a device not seen before raises an alert; the same device does not, whatever its IP', async () => {
  const ctx = fakeCtx();
  await S.runAdminSignIn(ctx, req(OWNER));
  assert.deepEqual(ctx.pushes.map(p => p.title), ['New device signed in']);
  await S.runAdminSignIn(ctx, req(OWNER));                       // a reload: no new line
  assert.equal(ctx.lines.length, 1);
  await S.runAdminSignIn(ctx, req(OWNER, { ip: '1.1.1.1' }));    // a VPN: a new line, no alert
  assert.equal(ctx.lines.length, 2);
  assert.equal(ctx.pushes.length, 1);
  await S.runAdminSignIn(ctx, req(OWNER, { data: { device: 'device-bbbbbbbb' } }));
  assert.equal(ctx.pushes.length, 2);
});

test('every refused attempt is written down and pushed', async () => {
  const ctx = fakeCtx();
  const forged = { token: { ...OWNER.token, firebase: { sign_in_provider: 'custom' } } };
  for (const auth of [STRANGER, forged, undefined]) await S.runAdminSignIn(ctx, req(auth));
  assert.deepEqual(ctx.lines.map(l => l.result), ['refused', 'refused', 'refused']);
  assert.equal(ctx.pushes.length, 3);
  for (let i = 0; i < 40; i++) await S.runAdminSignIn(ctx, req(STRANGER));
  assert.equal(ctx.pushes.length, 31, 'then one notice that more are coming, instead of a flood');
  assert.equal(ctx.pushes.at(-1).title, 'Many refused sign-ins');
});

test('the second inbox user may use the inbox, not the admin', async () => {
  const ctx = fakeCtx();
  await S.runAdminSignIn(ctx, req(COLLEAGUE, { data: { page: 'inbox' } }));
  await S.runAdminSignIn(ctx, req(COLLEAGUE));
  assert.deepEqual(ctx.lines.map(l => l.result), ['ok', 'refused']);
});

test('only the owner gets the list; it shows time, device, IP and country', async () => {
  const ctx = fakeCtx();
  await S.runAdminSignIn(ctx, req(OWNER));
  await assert.rejects(S.runAdminSignInList(ctx, req(STRANGER)), e => e.code === 'permission-denied');
  const { signIns } = await S.runAdminSignInList(ctx, req(OWNER));
  assert.equal(signIns.length, 2);
  const ok = signIns.find(s => s.ok);
  assert.deepEqual([ok.ms, ok.device, ok.ip, ok.country], [ctx.at, 'Unknown device', '8.8.8.8', 'US']);
});

test('a device is named from what it says about itself', () => {
  assert.equal(S.browserName('iPhone Safari/'), 'iPhone, Safari');
  assert.equal(S.browserName('Mac OS X Chrome/'), 'Mac, Chrome');
  assert.equal(S.browserName(''), 'Unknown device');
});

test('countries come from the bundled database', () => {
  assert.equal(countryOf('8.8.8.8'), 'US');
  assert.equal(countryOf('not an address'), '');
});
