'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../shared/stay-extensions.js');
const T = Date.parse('2027-12-14T10:00:00Z');
const x = (status, over = {}) => ({ status, newCheckout: '2027-12-16', checkout: '2027-12-15', price: 170, dueMs: T + 5 * 60000, ...over });

test('what each extension shows, and which buttons it has', async () => {
  const { extensionView } = await load();
  const v = (s, o) => extensionView(x(s, o), T, { automatic: true });
  assert.deepEqual(v('offered'), { label: 'Offered', tone: '', text: 'Waiting for the guest\'s answer.', actions: [] });
  assert.equal(v('agreed').text, 'The guest agreed. Next step at 14:05, unless you write in the chat.');
  assert.deepEqual(v('waiting_approval').actions, ['approve', 'decline']);
  assert.deepEqual(v('confirmed').actions, ['undo']);
  assert.match(v('confirmed').text, /170 GEL cash to collect/);
  assert.deepEqual(v('attention', { reason: 'look at the booking', movedAtMs: T }), { label: 'Needs you', tone: 'red', text: 'look at the booking', actions: ['undo'] });
  assert.deepEqual(v('owner', { reason: 'pinned_room' }).actions, []);
  assert.match(v('owner', { reason: 'pinned_room' }).text, /pinned by hand/);
  assert.equal(v('undone').label, 'Undone');
  assert.match(v('something new').label, /something new/);
});

test('a tapped button is shown as on its way, without buttons', async () => {
  const { extensionView } = await load();
  assert.deepEqual(extensionView(x('waiting_approval', { ownerAction: 'approve' }), T, { automatic: true }).actions, []);
  assert.match(extensionView(x('confirmed', { ownerAction: 'undo' }), T, { automatic: true }).text, /up to 2 minutes/);
  assert.deepEqual(extensionView(x('undone', { ownerAction: 'undo' }), T).label, 'Undone');
});

test('open cash: not due yet, open, found, not found, with who and when', async () => {
  const { cashView } = await load();
  const r = (status, over) => cashView({ status, checkout: '2027-12-16', statusBy: 'Cleaner', statusAtMs: T, ...over }, '2027-12-16');
  assert.equal(r('open').label, 'Open');
  assert.equal(r('open', { checkout: '2027-12-17' }).label, 'Not due yet');
  assert.deepEqual(r('found'), { label: 'Found by cleaner', tone: 'green', text: 'Cleaner found it, 14:00.' });
  assert.deepEqual(r('not_found'), { label: 'Not found', tone: 'red', text: 'Cleaner did not find it, 14:00.' });
});

test('an attention that never changed MiniHotel has no undo; an offer nobody answered disappears after a day', async () => {
  const { extensionView, isShown } = await load();
  assert.deepEqual(extensionView(x('attention', { reason: 'r' }), T).actions, []);
  assert.equal(isShown(x('offered', { offeredAtMs: T - 25 * 3600000 }), T), false);
  assert.equal(isShown(x('offered', { offeredAtMs: T - 3600000 }), T), true);
  assert.equal(isShown(x('done', { offeredAtMs: T - 9 * 86400000 }), T), true);
});

test('manual mode: what the owner has to do, no Undo while the bot can not change MiniHotel; Automatic is not available', async () => {
  const { extensionView, EXTENSION_MODES, AUTOMATIC_AVAILABLE, modeInForce } = await load();
  const v = extensionView(x('waiting_owner'), T);
  assert.equal(v.label, 'Extend it');
  assert.match(v.text, /Extend the stay in MiniHotel to 16 Dec, then run the sync/);
  assert.deepEqual(v.actions, ['decline']);
  assert.deepEqual(extensionView(x('confirmed'), T).actions, []);
  assert.match(extensionView(x('owner', { reason: 'not_extended' }), T).text, /not extended/);
  assert.equal(AUTOMATIC_AVAILABLE, require('../../whatsapp-functions/stayExtension').MINIHOTEL_ON, 'the page and the bot agree');
  assert.deepEqual(EXTENSION_MODES.filter(m => m.available).map(m => m.id), ['off', 'manual']);
  assert.deepEqual(['off', 'manual', 'approve', 'auto', undefined].map(modeInForce), ['off', 'manual', 'manual', 'manual', 'off']);
});
