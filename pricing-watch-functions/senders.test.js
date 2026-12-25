'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./senders');

const quiet = { log() {}, error() {} };

test('Meta answers are read as ok with an id, or not ok with a reason', () => {
  assert.deepEqual(S.interpretMetaResponse({ messages: [{ id: 'wamid.1' }] }), { ok: true, id: 'wamid.1' });
  const bad = S.interpretMetaResponse({ error: { code: 132001, message: 'Template does not exist' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 132001);
  assert.match(bad.reason, /132001/);
  assert.equal(S.interpretMetaResponse({}).ok, false);
});

test('owner alert: the approved template first, with "Pricing" as the label and the issue text', async () => {
  const sent = [];
  const r = await S.sendOwnerAlert({ to: '995555123456', issue: 'No good price run today by 12:00.', send: async (p) => { sent.push(p); return { ok: true, id: 'wamid.1' }; }, log: quiet });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'template');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'template');
  assert.equal(sent[0].template.name, 'owner_alert');
  assert.deepEqual(sent[0].template.components[0].parameters.map((p) => p.text), ['Pricing', 'No good price run today by 12:00.']);
});

test('owner alert: tries the other language when the template is not found, then plain text', async () => {
  const sent = [];
  const send = async (p) => { sent.push(p); return p.type === 'template' ? { ok: false, code: 132001, reason: 'not found' } : { ok: true, id: 'wamid.2' }; };
  const r = await S.sendOwnerAlert({ to: '995555123456', issue: 'x', send, log: quiet });
  assert.equal(r.via, 'text');
  assert.deepEqual(sent.map((p) => p.type), ['template', 'template', 'text']);
  assert.match(sent[2].text.body, /Guest: Pricing\. Issue: x\./);
});

test('owner alert: another template failure goes straight to plain text; both failing reports not ok and never throws', async () => {
  const sent = [];
  const r = await S.sendOwnerAlert({ to: '1', issue: 'x', send: async (p) => { sent.push(p.type); throw new Error('network'); }, log: quiet });
  assert.equal(r.ok, false);
  assert.deepEqual(sent, ['template', 'text']);
});

test('template parameters have no line breaks and fit the length limit', () => {
  assert.equal(S.cleanParam('a\nb\t c', 50, 'x'), 'a b c');
  assert.equal(S.cleanParam('', 50, 'fallback'), 'fallback');
  assert.ok(S.cleanParam('word '.repeat(200), 500, 'x').length <= 500);
});

test('WhatsApp over the network: posts to Meta with the token and returns the checked answer', async () => {
  let call;
  const fetchFn = async (url, init) => { call = { url, init }; return { json: async () => ({ messages: [{ id: 'wamid.3' }] }) }; };
  const r = await S.sendWhatsApp({ to: '1', type: 'text' }, { token: 'T', phoneId: '123', fetchFn });
  assert.deepEqual(r, { ok: true, id: 'wamid.3' });
  assert.match(call.url, /graph\.facebook\.com\/v19\.0\/123\/messages$/);
  assert.equal(call.init.headers.Authorization, 'Bearer T');
  const down = await S.sendWhatsApp({}, { token: 'T', phoneId: '123', fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(down.ok, false);
  assert.equal(down.code, 'network');
});

test('push: only the owner\'s own phone when it is set and subscribed, else every device', () => {
  const subs = [{ id: 'a', subscription: { endpoint: 'A' } }, { id: 'b', subscription: { endpoint: 'B' } }];
  assert.deepEqual(S.urgentDevices(subs, 'b', quiet).map((s) => s.id), ['b']);
  assert.deepEqual(S.urgentDevices(subs, 'gone', quiet).map((s) => s.id), ['a', 'b']);
  assert.deepEqual(S.urgentDevices(subs, null, quiet).map((s) => s.id), ['a', 'b']);
});

test('push: sent to each device; a dead subscription is counted as failed, the others still get it', async () => {
  const subs = [{ id: 'a', subscription: { endpoint: 'A' } }, { id: 'b', subscription: { endpoint: 'B' } }];
  const r = await S.sendPush({ payload: { title: 't' }, loadSubscriptions: async () => subs,
    send: async (sub) => { if (sub.endpoint === 'B') { const e = new Error('gone'); e.statusCode = 410; throw e; } }, log: quiet });
  assert.deepEqual({ ok: r.ok, sent: r.sent, failed: r.failed }, { ok: true, sent: 1, failed: 1 });
});

test('push: no devices, or a read failure, is reported as not sent and never throws', async () => {
  assert.equal((await S.sendPush({ payload: {}, loadSubscriptions: async () => [], send: async () => {}, log: quiet })).ok, false);
  assert.equal((await S.sendPush({ payload: {}, loadSubscriptions: async () => { throw new Error('boom'); }, send: async () => {}, log: quiet })).ok, false);
});
