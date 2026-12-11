'use strict';
/**
 * The two Google accounts that may use the owner and inbox pages, pinned by a digest of Google's own account id.
 * A verified email is not enough: it must be a Google sign-in with exactly that one Google account.
 * The same digests are written into firestore.rules, storage.rules and tuya-functions (a test compares them).
 */
const crypto = require('crypto');

const PINS = {
  owner: '9270da3fd8e4120d9cfa41cc695c6882b2341a5ee8d1d5428ed404cbe88110ee',
  staff: '0d3bd73968d92b1ecb43b2c3b9da1aa2a1519cdb3d53fe46ce382d0aa9c2c730',
};

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function isPinnedGoogle(token, role) {
  if (!token || token.email_verified !== true || !token.firebase || token.firebase.sign_in_provider !== 'google.com') return false;
  const ids = (token.firebase.identities && token.firebase.identities['google.com']) || [];
  return ids.length === 1 && !!PINS[role] && hash(ids[0]) === PINS[role];
}

module.exports = { PINS, isPinnedGoogle };
