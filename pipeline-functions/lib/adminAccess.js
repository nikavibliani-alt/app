'use strict';
/**
 * Who may use the admin actions (move rooms, give door access). One list for the server;
 * shared/admin-auth.js (the sign-in screen) and firestore.rules repeat it, and a unit test compares.
 */
const ADMIN_EMAILS = ['nikavibliani@gmail.com'];

/** The signed-in Google account of a callable request is a verified admin. */
function isAdmin(auth) {
  const t = auth && auth.token;
  if (!t || t.email_verified !== true) return false;
  return ADMIN_EMAILS.includes(String(t.email || '').toLowerCase());
}

module.exports = { ADMIN_EMAILS, isAdmin };
