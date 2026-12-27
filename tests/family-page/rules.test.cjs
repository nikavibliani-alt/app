'use strict';
// The rules of the family page's own database, run in the Firestore emulator with invented accounts:
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 node --test tests/family-page/rules.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = 'demo-maxela';
const ROOT = path.join(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pinOf = (rules) => rules.match(/function isOwner\(\) \{ return googleAccount\('([^']+)', '([0-9a-f]{64})'\)/).slice(1);

test('the owner is the same account as in the main rules', () => {
  assert.deepEqual(pinOf(read('familypage.rules')), pinOf(read('firestore.rules')));
});

const KEY = 'k'.repeat(43);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (email, id, { provider = 'google.com', verified = true } = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'u', user_id: 'u',
    iat: now, exp: now + 600, email, email_verified: verified, firebase: { sign_in_provider: provider, identities: { 'google.com': [id] } } })}.`;
};
const OWNER = token('nikavibliani@gmail.com', 'invented-owner');
const value = (v) => ({ stringValue: v });

async function status(method, doc, who, fields) {
  const res = await fetch(`http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents/${doc}`, {
    method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${who}` } : {}) },
    body: fields ? JSON.stringify({ fields }) : undefined,
  });
  return res.status;
}

test('database rules', { skip: !HOST && 'needs the Firestore emulator' }, async (t) => {
  const real = read('familypage.rules');
  const rules = real.replace(pinOf(real)[1], crypto.createHash('sha256').update('invented-owner').digest('hex'));
  const put = await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rules: { files: [{ name: 'f.rules', content: rules }] } }),
  });
  assert.equal(put.status, 200);
  const link = { key: value(KEY), createdAt: { timestampValue: '2027-12-27T08:00:00Z' } };

  await t.test('you can make, read and remove the link, and read when it was opened', async () => {
    assert.equal(await status('PATCH', 'family/link', OWNER, link), 200);
    assert.equal(await status('GET', 'family/link', OWNER), 200);
    assert.ok([200, 404].includes(await status('GET', 'family/log', OWNER)));
    assert.equal(await status('DELETE', 'family/link', OWNER), 200);
  });

  await t.test('even you cannot save a weak key, extra fields, another document or the opened time', async () => {
    assert.equal(await status('PATCH', 'family/link', OWNER, { key: value('1234') }), 403);
    assert.equal(await status('PATCH', 'family/link', OWNER, { key: value(`${KEY}/../x`) }), 403);
    assert.equal(await status('PATCH', 'family/link', OWNER, { ...link, note: value('x') }), 403);
    assert.equal(await status('PATCH', 'family/link', OWNER, { createdAt: link.createdAt }), 403);
    assert.equal(await status('PATCH', 'family/other', OWNER, link), 403);
    assert.equal(await status('PATCH', 'family/log', OWNER, { lastOpenedAt: link.createdAt }), 403);
    assert.equal(await status('PATCH', 'reservations/x', OWNER, link), 403);
  });

  await t.test('nobody else can read or write anything', async () => {
    assert.equal(await status('PATCH', 'family/link', OWNER, link), 200);
    const others = [null, token('someone@gmail.com', 'someone'), token('nutsamargiani@gmail.com', 'invented-staff'),
      token('nikavibliani@gmail.com', 'another-google-account'), token('nikavibliani@gmail.com', 'invented-owner', { provider: 'password' }),
      token('nikavibliani@gmail.com', 'invented-owner', { verified: false })];
    for (const who of others) {
      for (const doc of ['family/link', 'family/log', 'family/other']) {
        assert.equal(await status('GET', doc, who), 403, doc);
        assert.equal(await status('PATCH', doc, who, link), 403, doc);
      }
      assert.equal(await status('DELETE', 'family/link', who), 403);
      assert.equal(await status('GET', 'family', who), 403);
    }
  });
});
