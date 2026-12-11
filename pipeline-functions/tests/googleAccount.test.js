'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { signedIn } = require('./helpers/signin');
const { isAdmin, ADMIN_EMAILS } = require('../lib/adminAccess');
const { isInboxUser, INBOX_EMAILS } = require('../lib/inboxAccess');

const owner = ADMIN_EMAILS[0];
const staff = INBOX_EMAILS.find(e => e !== owner);
const google = (provider, ids) => ({ firebase: { sign_in_provider: provider, identities: ids ? { 'google.com': ids } : {} } });
const NOT_THE_ACCOUNT = [
  google('password', ['owner-test-id']), google('custom', null), google('custom', ['owner-test-id']),
  google('google.com', ['someone-else']), google('google.com', ['owner-test-id', 'another']), google('google.com', null), { firebase: undefined },
];

test('a verified owner email is not enough: it must be Google sign-in with the pinned account', () => {
  assert.equal(isAdmin({ token: signedIn(owner) }), true);
  assert.equal(isInboxUser({ token: signedIn(owner) }), true);
  for (const over of NOT_THE_ACCOUNT) {
    assert.equal(isAdmin({ token: signedIn(owner, over) }), false, JSON.stringify(over));
    assert.equal(isInboxUser({ token: signedIn(owner, over) }), false, JSON.stringify(over));
  }
});

test('the same for the staff inbox, and staff are not admins', () => {
  assert.equal(isInboxUser({ token: signedIn(staff) }), true);
  assert.equal(isAdmin({ token: signedIn(staff) }), false);
  assert.equal(isInboxUser({ token: signedIn(staff, google('google.com', ['owner-test-id'])) }), false);   // another person's id
  assert.equal(isInboxUser({ token: signedIn(staff, google('password', ['staff-test-id'])) }), false);
});

test('the rules and the lock functions pin the same accounts as the server', () => {
  const real = fs.readFileSync(path.join(__dirname, '../lib/google-account.js'), 'utf8').match(/[a-f0-9]{64}/g);
  assert.equal(real.length, 2);
  const read = f => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
  for (const f of ['firestore.rules', 'storage.rules', 'tuya-functions/index.js']) assert.ok(read(f).includes(real[0]), 'owner pin missing in ' + f);
  assert.ok(read('firestore.rules').includes(real[1]), 'staff pin missing in the rules');
  assert.ok(read('pipeline-functions/lib/passport-owner.js').includes("require('./google-account')"), 'passports must use the same pin');
});
