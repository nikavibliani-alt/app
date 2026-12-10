'use strict';
/**
 * A guest record as it may travel back to a guest's browser. Name and arrival date are enough to find a booking,
 * so a record never carries the full phone/email, a link to the passport, or the signed agreement.
 * 'on-file' keeps "a passport was uploaded" true for the page.
 */
const HIDDEN = ['agreementSignature', 'agreementText', 'agreementRules', 'nationality'];

function maskContact(contact) {
  const s = String(contact || '').trim();
  if (!s) return '';
  if (s.includes('@') && !s.startsWith('@')) return s.slice(0, 1) + '•••@' + s.split('@').pop();
  return '••••' + s.replace(/\D/g, '').slice(-4);
}

function redactGuest(guest) {
  if (!guest) return guest;
  const out = { ...guest };
  for (const k of HIDDEN) delete out[k];
  if (out.contact !== undefined) out.contact = maskContact(out.contact);
  if (out.passportUrl) out.passportUrl = 'on-file';
  return out;
}

module.exports = { redactGuest, maskContact };
