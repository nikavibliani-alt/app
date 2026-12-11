'use strict';
/**
 * Encryption of stored passport photos: AES-256-GCM.
 * Stored bytes: 12-byte IV, 16-byte tag, ciphertext. The booking and kind are bound in as additional data, so a file
 * only opens for the booking it was uploaded for.
 */
const crypto = require('crypto');

const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEALED = 'v1';

/** The 32-byte key from the secret's text (base64), or null when it is missing or not 32 bytes. */
function keyFrom(text) {
  const key = Buffer.from(String(text || '').trim(), 'base64');
  return key.length === 32 ? key : null;
}

/** Which key sealed a file: the first 8 hex characters of the key's sha256. */
const keyName = key => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);

const additional = (bookingId, kind) => Buffer.from(`photos|${bookingId}|${kind}`, 'utf8');
const needKey = key => { if (!key) throw Object.assign(new Error('No photo key'), { code: 'NO_KEY' }); };

function seal(key, plain, bookingId, kind) {
  needKey(key);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(additional(bookingId, kind));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Throws on a wrong key, booking or kind, or if one byte was changed. */
function open(key, sealed, bookingId, kind) {
  needKey(key);
  if (!sealed || sealed.length < IV_BYTES + TAG_BYTES) throw new Error('Not a sealed photo');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(additional(bookingId, kind));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

module.exports = { keyFrom, keyName, seal, open, SEALED, IV_BYTES, TAG_BYTES };
