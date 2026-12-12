'use strict';

// The bot's console. Every module that logs starts with
//   const console = require('./logSafe');
// so nothing it prints carries a guest's phone or email: phones keep their last
// 4 digits, WhatsApp message ids (the phone number is encoded inside them) keep
// their last 8 characters. Names and message text can't be recognized in code,
// so log lines must not include them (use withoutGuestName / webhookValueForLog).
// logSafe.test.js fails if a module logs without this.

const { inspect } = require('node:util');

const realConsole = globalThis.console;

const WAMID = /wamid\.[A-Za-z0-9+/=_-]+/g;
const EMAIL = /[^\s"'<>(),:;]+@[^\s"'<>(),:;]+\.[A-Za-z]{2,}/g;
// "+995 500 00 00 00" (written with a plus and spaces), or 9 or more digits in a row.
const SPACED_PHONE = /\+\d(?:[ ().-]{0,2}\d){7,}/g;
const LONG_NUMBER = /(?<![0-9A-Za-z])\+?\d{9,}(?![0-9A-Za-z])/g;
// Our reservation numbers (9 digits starting with 00) are not phones and are needed to follow a run.
const RESERVATION_NUMBER = /^00\d{7}$/;

const last4 = (s) => `…${s.replace(/\D/g, '').slice(-4)}`;

/** Text with phones, WhatsApp message ids and guest emails masked. */
function maskText(value) {
  return String(value)
    .replace(WAMID, (id) => `wamid…${id.slice(-8)}`)
    .replace(EMAIL, (m) => (/\.gserviceaccount\.com$/i.test(m) ? m : '[email]'))
    .replace(SPACED_PHONE, last4)
    .replace(LONG_NUMBER, (n) => (RESERVATION_NUMBER.test(n) ? n : last4(n)));
}

/** One console argument, masked. Errors keep their stack; objects are printed as text. */
function maskArg(arg) {
  if (arg === null || arg === undefined || typeof arg === 'boolean') return arg;
  if (typeof arg === 'number') return Math.abs(arg) >= 1e8 ? maskText(arg) : arg;
  if (typeof arg === 'string') return maskText(arg);
  return maskText(inspect(arg, { depth: 4, breakLength: Infinity }));
}

/** "Anna Petrova / Shartava 6-2" (an alert's title) -> "Shartava 6-2". Titles without a name are unchanged. */
function withoutGuestName(title) {
  const text = String(title || '');
  const at = text.lastIndexOf(' / ');
  return at === -1 ? text : text.slice(at + 3);
}

// Webhook fields about the WhatsApp account itself. Every other field can hold
// guests' messages, names or phones (echoes, history, contacts).
const ACCOUNT_FIELD = /^(account_|message_template_|phone_number_|business_|security$)/;

/** A webhook value for the logs: the content for account fields, else only its shape. */
function webhookValueForLog(field, value) {
  if (ACCOUNT_FIELD.test(String(field || ''))) return maskText(JSON.stringify(value) || '').slice(0, 1000);
  if (!value || typeof value !== 'object') return typeof value;
  return Object.entries(value).map(([k, v]) => (Array.isArray(v) ? `${k}[${v.length}]` : k)).join(', ') || 'empty';
}

const call = (method) => (...args) => realConsole[method](...args.map(maskArg));

module.exports = {
  log: call('log'),
  info: call('info'),
  warn: call('warn'),
  error: call('error'),
  debug: call('debug'),
  maskText,
  withoutGuestName,
  webhookValueForLog,
};
