'use strict';
/** Where a passport file may live. Nothing else is ever stored on a guest record or opened by a link. */
const PASSPORT_PATH = /^passport_uploads\/[A-Za-z0-9-]{8,64}\/[A-Za-z0-9-]{8,64}$/;
const passportPath = v => (typeof v === 'string' && PASSPORT_PATH.test(v) ? v : '');
module.exports = { PASSPORT_PATH, passportPath };
