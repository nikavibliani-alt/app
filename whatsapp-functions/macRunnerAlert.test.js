'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signInAlert } = require('./macRunnerAlert');

const stamp = (n) => ({ toMillis: () => n });

test('a sign-out alerts, with a link to the MiniHotel card', () => {
  assert.deepEqual(signInAlert(undefined, { reason: 'signed out', at: stamp(1) }), {
    title: 'MiniHotel needs you to sign in',
    body: 'You are signed out. Open MiniHotel in Chrome on your Mac and sign in.',
    url: '/checkin-admin?tab=minihotel',
    tag: 'mac-runner-signin',
  });
});

test('the human check says so', () => {
  assert.match(signInAlert({ reason: 'signed out', at: stamp(1) }, { reason: 'human check', at: stamp(2) }).body, /human check/);
});

test('nothing else alerts: the Mac going offline, a rewrite, a removal or an unknown reason', () => {
  const one = { reason: 'signed out', at: stamp(1) };
  assert.equal(signInAlert(one, { ...one }), null);
  assert.equal(signInAlert(one, undefined), null);
  assert.equal(signInAlert(undefined, { reason: 'offline', at: stamp(2) }), null);
});
