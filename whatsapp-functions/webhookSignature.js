'use strict';

// Meta signs every webhook delivery with the app secret (header X-Hub-Signature-256, over the exact bytes sent).
// Without this check anyone who knew the address could post made-up guest messages and have them answered.

const crypto = require('crypto');

function validMetaSignature(rawBody, header, appSecret) {
  const secret = String(appSecret || '').trim();
  const match = /^sha256=([0-9a-f]{64})$/i.exec(String(header || ''));
  if (!secret || !match || !rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(match[1], 'hex'));
}

module.exports = { validMetaSignature };
