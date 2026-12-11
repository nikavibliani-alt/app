'use strict';
// Fake sign-ins for tests: the two pinned accounts are replaced by test ids.
const crypto = require('crypto');
const G = require('../../lib/google-account');
const { ADMIN_EMAILS } = require('../../lib/adminAccess');
const hash = v => crypto.createHash('sha256').update(v).digest('hex');
G.PINS.owner = hash('owner-test-id');
G.PINS.staff = hash('staff-test-id');
const idFor = email => (ADMIN_EMAILS.includes(String(email).toLowerCase()) ? 'owner-test-id' : 'staff-test-id');
const signedIn = (email, over = {}) => ({ email, email_verified: true, firebase: { sign_in_provider: 'google.com', identities: { 'google.com': [idFor(email)] } }, ...over });
module.exports = { signedIn };
