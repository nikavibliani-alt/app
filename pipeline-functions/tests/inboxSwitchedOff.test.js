'use strict';
// The Booking.com inbox bridge is switched off (11 Dec 2026): nothing may be able to write
// emails into the inbox or read queued replies. The functions below held the shared inbox key
// or depended on the Gmail script, so none of them may be deployed from this codebase.
const test = require('node:test');
const assert = require('node:assert');

const fns = require('../index.js');
const exported = Object.keys(fns);

test('functions that take emails in, hand replies out or talk to the Gmail script are not exported', () => {
  for (const name of ['inboxEmailIngest', 'inboxOutbox', 'inboxSendReply', 'inboxAiRun', 'inboxScriptWatch']) {
    assert.ok(!exported.includes(name), `${name} must not be exported`);
  }
});

test('no exported function is bound to the inbox key or the Gmail script address', () => {
  for (const [name, fn] of Object.entries(fns)) {
    const secrets = ((fn && fn.__endpoint && fn.__endpoint.secretEnvironmentVariables) || []).map(s => s.secret || s.key);
    for (const s of secrets) assert.ok(!/^INBOX_(INGEST_KEY|SCRIPT_URL)/.test(s), `${name} is bound to ${s}`);
  }
});

test('the codebase declares no inbox secret at all, so a deploy works while the keys are disabled', () => {
  // The Firebase deploy tool checks every declared secret, bound or not. A disabled key that is still
  // declared makes every deploy of this codebase fail ("latest version ... is in illegal state DISABLED").
  const { declaredParams } = require('firebase-functions/params');
  const inbox = declaredParams.map(p => p.name).filter(n => /^INBOX_/.test(n));
  assert.deepStrictEqual(inbox, [], `still declared: ${inbox.join(', ')}`);
});

test('the rest of the inbox screen still has its functions (old mail stays readable)', () => {
  for (const name of ['inboxCheckinLink', 'inboxReviewHandled', 'inboxBookingPanel', 'inboxAiAction', 'inboxSort', 'inboxStatsOnWrite']) {
    assert.ok(exported.includes(name), `${name} should still be exported`);
  }
});
