'use strict';
/**
 * Who may use the admin actions (move rooms, give door access). One list for the server;
 * shared/admin-auth.js (the sign-in screen) and firestore.rules repeat it, and a unit test compares.
 */
const { isPinnedGoogle } = require('./google-account');
const ADMIN_EMAILS = ['nikavibliani@gmail.com'];

/** The caller signed in with Google, with the pinned owner account. */
function isAdmin(auth) {
  const t = auth && auth.token;
  if (!t || t.email_verified !== true) return false;
  return ADMIN_EMAILS.includes(String(t.email || '').toLowerCase()) && isPinnedGoogle(t, 'owner');
}

module.exports = { ADMIN_EMAILS, isAdmin };
