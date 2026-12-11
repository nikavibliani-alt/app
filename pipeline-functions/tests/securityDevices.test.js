'use strict';
// Security and passport alerts reach approved phones only; a newly registered phone gets none until the owner says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../controllers/securityDevices');
const { sendToApproved, addressKey } = require('../lib/security-push');
const { ADMIN_EMAILS } = require('../lib/adminAccess');

const phone = (id, created) => ({ id, subscription: { endpoint: 'https://push.example.com/' + id }, userAgent: 'iPhone', created, refreshed: created });
const google = email => ({ token: { email, email_verified: true, firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['1000'] } } } });
const OWNER = google(ADMIN_EMAILS[0]);
const key = p => addressKey(p.subscription);
const quiet = { log() {}, error() {} };

function world() {
  const phones = [phone('mine', 1), phone('staff', 2), phone('work', 3)];
  const approved = new Set([key(phones[0]), key(phones[2])]);
  const reached = [];
  const records = [];
  const send = payload => sendToApproved(payload, {
    subscriptions: async () => phones, approvedKeys: async () => approved, drop: async () => {}, log: quiet,
    send: async (sub, text) => { reached.push([sub.endpoint.split('/').pop(), JSON.parse(text).title]); },
  });
  const ctx = {
    ownerPin: '',
    now: () => Date.parse('2026-10-12T08:00:00Z'),
    entry: (request, page) => ({ page }),
    record: async line => { records.push(line); },
    subscriptions: async () => phones.map(p => ({ ...p })),
    approvedKeys: async () => approved,
    approve: async k => { approved.add(k); },
    revoke: async k => { approved.delete(k); },
    push: send,
  };
  const who = title => reached.filter(r => r[1] === title).map(r => r[0]).sort();
  return { phones, approved, reached, records, ctx, send, who };
}

test('an alert reaches the approved phones and no other', async () => {
  const w = world();
  await w.send({ title: 'Passport opened' });
  assert.deepEqual(w.who('Passport opened'), ['mine', 'work']);
});

test('approval belongs to the push address: another address under the same record gets nothing', async () => {
  const w = world();
  w.phones[0].subscription = { endpoint: 'https://push.example.com/swapped' };
  await w.send({ title: 'Passport opened' });
  assert.deepEqual(w.who('Passport opened'), ['work']);
});

test('a newly registered phone is announced to the approved ones and gets nothing itself', async () => {
  const w = world();
  const added = phone('new', 4);
  w.phones.push(added);
  await D.runRegistration(w.ctx, null, added);
  assert.deepEqual(w.who('A phone registered for notifications'), ['mine', 'work']);
  await D.runRegistration(w.ctx, added, { ...added, updatedAt: 'later' });   // the same phone saving again
  await D.runRegistration(w.ctx, null, w.phones[0]);                          // an approved one
  assert.equal(w.reached.length, 2);
  await w.send({ title: 'Passport opened' });
  assert.deepEqual(w.who('Passport opened'), ['mine', 'work']);
});

test('only the owner can list phones or approve one, and approvals are announced', async () => {
  const w = world();
  const staff = key(w.phones[1]);
  const other = google('stranger@example.com');
  await assert.rejects(D.runSecurityDevices(w.ctx, { auth: other, data: {} }), e => e.code === 'permission-denied');
  await assert.rejects(D.runSecurityDeviceSet(w.ctx, { auth: other, data: { key: staff, approved: true } }), e => e.code === 'permission-denied');
  assert.ok(!w.approved.has(staff));
  const list = await D.runSecurityDevices(w.ctx, { auth: OWNER, data: { address: key(w.phones[2]) } });
  assert.deepEqual(list.devices.map(d => [d.approved, d.current]), [[true, false], [false, false], [true, true]]);
  assert.equal((await D.runSecurityDeviceSet(w.ctx, { auth: OWNER, data: { key: staff, approved: true } })).ok, true);
  assert.deepEqual(w.who('Security alerts turned on for a phone'), ['mine', 'staff', 'work']);
  await D.runSecurityDeviceSet(w.ctx, { auth: OWNER, data: { key: staff, approved: false } });
  assert.deepEqual(w.who('Security alerts turned off for a phone'), ['mine', 'staff', 'work'], 'the removed phone is told too');
  assert.ok(!w.approved.has(staff));
});
