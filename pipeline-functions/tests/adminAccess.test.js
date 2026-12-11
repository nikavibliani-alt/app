'use strict';
// Admin actions are for the owner's verified Google login only. No password is accepted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isAdmin, ADMIN_EMAILS } = require('../lib/adminAccess');
const { signedIn } = require('./helpers/signin');

const auth = (email, verified = true) => ({ uid: 'u', token: signedIn(email, { email_verified: verified }) });

test('only a verified owner account is an admin', () => {
  assert.equal(isAdmin(auth('nikavibliani@gmail.com')), true);
  assert.equal(isAdmin(auth('NikaVibliani@gmail.com')), true);
  assert.equal(isAdmin(auth('nikavibliani@gmail.com', false)), false);
  assert.equal(isAdmin(auth('someone@gmail.com')), false);
  assert.equal(isAdmin(null), false);
  assert.equal(isAdmin({ uid: 'u', token: {} }), false);
});

test('the admin sign-in screen lists the same people as the server', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../shared/admin-auth.js'), 'utf8');
  const listed = [...src.match(/ADMIN_EMAILS\s*=\s*\[([^\]]*)\]/)[1].matchAll(/["']([^"']+)["']/g)].map(m => m[1]);
  assert.deepEqual(listed, ADMIN_EMAILS);
});

test('adminAction refuses a call without that login, whatever password it carries', async () => {
  const { registerCloudFunction } = require('../controllers/adminAction');
  const fn = registerCloudFunction();
  for (const request of [
    { data: { actionType: 'force_unlock', password: 'anything', payload: {} } },
    { data: { actionType: 'move', payload: {} }, auth: auth('someone@gmail.com') },
    { data: { actionType: 'move', payload: {} }, auth: auth('nikavibliani@gmail.com', false) },
  ]) {
    await assert.rejects(Promise.resolve(fn.run(request)), e => e.code === 'permission-denied');
  }
});

test('adminAction no longer holds a password secret', () => {
  const src = fs.readFileSync(path.join(__dirname, '../controllers/adminAction.js'), 'utf8');
  assert.ok(!/ADMIN_ACTION_PASSWORD/.test(src));
});
