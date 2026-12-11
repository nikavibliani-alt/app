'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { validMetaSignature } = require('./webhookSignature');

const SECRET = 'test-app-secret';
const body = Buffer.from('{"entry":[{"changes":[{"value":{"messages":[{"text":{"body":"გამარჯობა"}}]}}]}]}');
const sign = (buf, secret = SECRET) => 'sha256=' + crypto.createHmac('sha256', secret).update(buf).digest('hex');

test('a delivery signed with the app secret over the exact bytes is accepted', () => {
  assert.equal(validMetaSignature(body, sign(body), SECRET), true);
  assert.equal(validMetaSignature(body, sign(body), SECRET + '\n'), true, 'a newline stored with the secret does not matter');
});

test('anything else is refused', () => {
  const changed = Buffer.from(body);
  changed[10] ^= 1;
  for (const [name, args] of [
    ['no signature', [body, undefined, SECRET]],
    ['wrong secret', [body, sign(body, 'other'), SECRET]],
    ['body changed after signing', [changed, sign(body), SECRET]],
    ['old sha1 style', [body, 'sha1=abc', SECRET]],
    ['garbage', [body, 'sha256=zz', SECRET]],
    ['no secret configured', [body, sign(body), '']],
    ['no body', [undefined, sign(body), SECRET]],
  ]) assert.equal(validMetaSignature(...args), false, name);
});
