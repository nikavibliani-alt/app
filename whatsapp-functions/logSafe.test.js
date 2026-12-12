'use strict';

// All phones, names and ids here are invented.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const safe = require('./logSafe');

/** What reaches the real console while `fn` runs. */
function captured(fn) {
  const lines = [];
  const original = {};
  for (const m of ['log', 'warn', 'error']) {
    original[m] = console[m];
    console[m] = (...args) => lines.push(args.map(String).join(' '));
  }
  try { fn(); } finally { Object.assign(console, original); }
  return lines.join('\n');
}

const PHONE = '995500001234';

test('phones keep only their last 4 digits, however they are logged', () => {
  const out = captured(() => {
    safe.log('worker: STOPPED for', PHONE);
    safe.log(`path whatsapp_pending/${PHONE}`);
    safe.log(`key other_property_${PHONE}_007000001`);
    safe.log('body', JSON.stringify({ phone: PHONE, batchToken: 'x' }));
    safe.log('result', { outcome: 'summarized', phone: PHONE });
    safe.warn('typed', '+995 500 00 12 34', '+995-500-001234', Number(PHONE));
    safe.error('failed', new Error(`No document to update: whatsapp_pending/${PHONE}`));
  });
  assert.doesNotMatch(out, /99550000|500 00 12|500-00/);
  assert.equal(out.match(/…1234/g).length >= 9, true, out);
  assert.match(out, /at .*logSafe\.test\.js/, 'an error keeps its stack');
});

test('WhatsApp message ids (the phone is encoded inside) are shortened; emails are masked', () => {
  const id = `wamid.${Buffer.from(`\x1d\x05\x12\x0c${PHONE}\x15\x02\x00RANDOMPART`, 'latin1').toString('base64')}`;
  assert.equal(safe.maskText(`duplicate message ${id} — skipping`), `duplicate message wamid…${id.slice(-8)} — skipping`);
  assert.equal(safe.maskText('from test.guest@example.com now'), 'from [email] now');
  assert.equal(safe.maskText('denied for bot@project.iam.gserviceaccount.com'), 'denied for bot@project.iam.gserviceaccount.com');
});

test('dates, prices, rooms, tokens and reservation numbers stay readable', () => {
  for (const s of [
    'check_extension 6-4, checkout 2027-12-15, new checkout 2027-12-18: 540-600 GEL',
    'history scoped to current stay, after 2027-12-08T09:32:30.123Z',
    'summarizeGuestConversation: reservation 009000001 -> ok',
    'batchToken 3f2b8c1a-1111-4222-8333-123456789abc',
    'Meta error 131053: Media upload error',
  ]) assert.equal(safe.maskText(s), s);
});

test('withoutGuestName: an alert title without the guest', () => {
  assert.equal(safe.withoutGuestName('Test Guest / Shartava 6-4'), 'Shartava 6-4');
  assert.equal(safe.withoutGuestName('A / B / unknown property'), 'unknown property');
  assert.equal(safe.withoutGuestName('URGENT: Shartava 6-4 locked out'), 'URGENT: Shartava 6-4 locked out');
});

test('webhookValueForLog: account notices in full, anything that can hold guest data only as its shape', () => {
  const echo = { messaging_product: 'whatsapp', message_echoes: [{ to: PHONE, text: { body: 'private words' } }] };
  assert.equal(safe.webhookValueForLog('smb_message_echoes', echo), 'messaging_product, message_echoes[1]');
  assert.equal(safe.webhookValueForLog('smb_app_state_sync', { state_sync: [{ contact: { full_name: 'Test Guest' } }] }), 'state_sync[1]');
  assert.equal(safe.webhookValueForLog('history', undefined), 'undefined');
  assert.match(safe.webhookValueForLog('account_alerts', { alert_type: 'PAYMENT_ISSUE' }), /PAYMENT_ISSUE/);
  assert.equal(safe.webhookValueForLog('phone_number_quality_update', { display_phone_number: PHONE }), '{"display_phone_number":"…1234"}');
});

// The guard for future changes.
const SOURCES = ['', 'knowledge'].flatMap((dir) => fs.readdirSync(path.join(__dirname, dir))
  .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js') && f !== 'logSafe.js')
  .map((f) => path.join(dir, f)));

test('every bot module that uses console uses the masking one', () => {
  const using = [];
  for (const f of SOURCES) {
    const code = fs.readFileSync(path.join(__dirname, f), 'utf8');
    if (!/\bconsole\b/.test(code.replace(/\/\/.*$/gm, ''))) continue;
    using.push(f);
    assert.match(code, /^const console = require\('\.\.?\/logSafe'\);/m, `${f} logs without logSafe`);
  }
  assert.ok(using.includes('index.js') && using.length >= 9, using.join(', '));
});

test('no log line includes a guest name, message text or the raw webhook data', () => {
  for (const f of SOURCES) {
    // In index.js `label` is "<guest name> / <room>"; elsewhere it is a photo or video's label.
    if (f === 'index.js') assert.doesNotMatch(fs.readFileSync(path.join(__dirname, f), 'utf8'), /console\.\w+\([^\n]*(?:\$\{label\}|, label\b)/);
    for (const line of fs.readFileSync(path.join(__dirname, f), 'utf8').split('\n')) {
      if (!/\b(?:console|log)\.(?:log|warn|error|info|debug)\(/.test(line)) continue;
      assert.doesNotMatch(line, /\$\{(?:guestName|name|firstName|combinedGuestText)\}|[,(]\s*(?:guestName|name|firstName|combinedGuestText|aiReply)\s*[,)]|JSON\.stringify\(value\)/, `${f}: ${line.trim().slice(0, 120)}`);
    }
  }
});
