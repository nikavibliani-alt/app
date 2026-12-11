'use strict';
/**
 * The one account that may ever see a passport. This is deliberately not a setting: changing it takes a code change
 * and a deploy.
 *
 * The email alone is not enough. A server key could create a sign-in for any account, so the sign-in must have been
 * made with Google itself, and once OWNER_GOOGLE_ID_SHA256 is filled in it must be this exact Google account.
 */
const crypto = require('crypto');

const OWNER_EMAIL = 'nikavibliani@gmail.com';
const OWNER_GOOGLE_ID_SHA256 = '9270da3fd8e4120d9cfa41cc695c6882b2341a5ee8d1d5428ed404cbe88110ee';   // pinned after the owner's first opening

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const googleIds = token => (token && token.firebase && token.firebase.identities && token.firebase.identities['google.com']) || [];

/** What the access log keeps to tell Google accounts apart without naming them. */
const accountMark = token => (googleIds(token).length ? hash(googleIds(token)[0]) : '');

function isPassportOwner(token, pin = OWNER_GOOGLE_ID_SHA256) {
  if (!token || token.email_verified !== true || String(token.email || '').toLowerCase() !== OWNER_EMAIL) return false;
  if (!token.firebase || token.firebase.sign_in_provider !== 'google.com') return false;
  const ids = googleIds(token);
  if (!ids.length) return false;
  return !pin || (ids.length === 1 && hash(ids[0]) === pin);
}

module.exports = { isPassportOwner, accountMark };
