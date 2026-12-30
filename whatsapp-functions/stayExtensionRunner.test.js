'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runExtensions } = require('./stayExtensionRunner');

const MIN = 60000;
const T0 = Date.parse('2027-12-14T10:00:00Z');
const RES = { reservationNumber: '009000001', roomCode: '6-4', minihotelRoom: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', status: 'OK2', syncSource: 'minihotel_api', source: 'booking' };
const DOC = { id: 'x', status: 'agreed', phone: '995500000000', lang: 'en', guestName: 'Test Guest', reservationNumber: '009000001', roomCode: '6-4', minihotelRoom: 'M-6-4', checkin: '2027-12-12', checkout: '2027-12-15', newCheckout: '2027-12-16', price: 170, offeredAtMs: T0 - 20 * MIN, agreedAtMs: T0 - 15 * MIN, dueMs: T0 };

/** One world: our data, a pretend MiniHotel, and everything that was sent. */
function world({ minihotelOn = true, doc = {}, mode = 'auto', facts = {}, rows = [], onSave = null } = {}) {
  const w = {
    minihotelOn, now: T0, doc: { ...DOC, ...doc }, mode, health: { okAtMs: T0, checkedAtMs: T0 }, guest: [], cash: [], alerts: [], saves: [], rows, mhDown: false, signIns: 0,
    facts: { form: { aptId: '6-4' }, reservation: { ...RES }, sameNumber: [RES], bookings: [RES], ownerWrote: false, guestTexts: [], ...facts },
    mh: { departure: '2027-12-15', phone: '500', amount: 600 },
  };
  const booking = () => ({
    reservationId: '009000001', arrival: '2027-12-12T14:00:00', departure: `${w.mh.departure}T12:00:00`, status: 'OK2', firstName: 'Test', lastName: 'Guest', phone: w.mh.phone, pricing: { priceList: 'GEL', current: { amount: w.mh.amount, currency: 'GEL' } },
    members: [{ serialId: '00001', room: 'M-6-4', arrival: '2027-12-12T00:00:00', departure: `${w.mh.departure}T00:00:00`, meal: 'RO', guests: { adults: 2 }, mealsByDay: [], guestDetails: [], eTuristVoucher: [] }],
  });
  const c = (d) => d.replace(/-/g, '');
  const up = () => { if (w.mhDown) throw new Error('MiniHotel GET gave HTTP 500'); };
  w.deps = {
    now: () => w.now,
    log: { log() {}, warn() {}, error() {} },
    config: async () => ({ autoExtendMode: w.mode }),
    alertLogin: async (a) => { w.loginAlerts = [...(w.loginAlerts || []), a]; },
    active: async () => (['waiting_owner', 'agreed', 'waiting_approval', 'moving', 'moved', 'verified', 'confirming', 'confirmed', 'attention', 'undoing'].includes(w.doc.status) ? [{ ...w.doc }] : []),
    update: async (id, from, patch) => { if (w.doc.status !== from) return false; Object.assign(w.doc, patch); return true; },
    minihotelOn: w.minihotelOn,
    booking: async () => ({ checkout: w.facts.reservation.checkout, ownerTexts: w.ownerTexts || [] }),
    facts: async () => w.facts,
    minihotel: () => {
      w.signIns += 1;
      return {
        booking: async () => { up(); return booking(); },
        list: async () => { up(); return [{ reservationNumber: '009000001', roomNumber: 'M-6-4', roomType: 'MAXELA', checkIn: '20271212', checkOut: c(w.mh.departure), status: 'OK2' }, ...w.rows]; },
        roomAvailable: async () => { up(); return true; },
        save: async (n, p) => { w.saves.push(p.rooms[0].checkOut); if (onSave) await onSave(w, p); else w.mh.departure = p.rooms[0].checkOut; },
      };
    },
    cash: { create: async (x) => { w.cash.push(['create', x.price]); }, cancel: async () => { w.cash.push(['cancel']); } },
    health: { get: async () => w.health || null, set: async (h) => { w.health = h; } },
    sendGuest: async (doc, text) => { w.guest.push(text); return { ok: !w.guestFails }; },
    alert: async (a) => { w.alerts.push(a); },
  };
  w.run = async (minutes = 0) => { w.now += minutes * MIN; await runExtensions(w.deps); return w.doc.status; };
  w.synced = () => { w.facts.reservation = { ...RES, checkout: w.mh.departure }; w.facts.sameNumber = [w.facts.reservation]; w.facts.bookings = [w.facts.reservation]; };
  return w;
}
const other = (over = {}) => ({ reservationNumber: '2', roomNumber: 'M-6-4', roomType: 'MAXELA', checkIn: '20271215', checkOut: '20271218', status: 'OK2', ...over });
const text = (w) => w.alerts.map((a) => a.issue).join(' | ');

test('the whole way: moved after 15 minutes, checked again, confirmed only when our system has the new date', async () => {
  const w = world({ doc: { dueMs: T0 + MIN } });
  assert.equal(await w.run(), 'agreed', 'not before the 15 minutes');
  assert.equal(w.signIns, 0);
  assert.equal(await w.run(1), 'moved');
  assert.deepEqual(w.saves, ['2027-12-16']);
  assert.equal(await w.run(2), 'moved', 'the second check waits 3 to 4 minutes');
  assert.equal(await w.run(2), 'verified');
  assert.deepEqual([w.guest, w.alerts], [[], []], 'nothing said yet');
  w.synced();
  assert.equal(await w.run(4), 'confirmed');
  assert.deepEqual(w.guest, ['Your stay is extended until 16 December, checkout is at 12:00. Please leave 170 GEL in cash in the apartment on your checkout day.']);
  assert.equal(w.alerts.length, 1);
  assert.match(w.alerts[0].issue, /extended by one night in Shartava 6-4\. New checkout 16 December\. 170 GEL cash to collect\. The guest was told\./);
  assert.equal(w.alerts[0].urgent, false);
  await w.run(2);
  assert.equal(w.guest.length, 1, 'once only');
  assert.equal(await w.run(3 * 24 * 60), 'done');
});

test('approve mode: MiniHotel is checked, then nothing moves without the owner\'s tap', async () => {
  const w = world({ mode: 'approve' });
  assert.equal(await w.run(), 'waiting_approval');
  assert.equal(w.saves.length, 0);
  assert.match(text(w), /Tap to approve/);
  await w.run(30);
  assert.equal(w.alerts.length, 1);
  w.doc.ownerAction = 'approve';
  assert.equal(await w.run(1), 'moved');
  assert.equal(w.doc.ownerAction, null, 'the tap is used up, so Undo can be tapped next');
  const no = world({ mode: 'approve', doc: { status: 'waiting_approval', ownerAction: 'decline' } });
  assert.equal(await no.run(), 'stopped');
  const late = world({ mode: 'approve', doc: { status: 'waiting_approval' } });
  assert.equal(await late.run(24 * 60), 'owner');
  assert.match(text(late), /not approved in time/);
  assert.equal(late.saves.length + no.saves.length + late.guest.length, 0);
});

test('anything wrong before the change: nothing is changed, the guest hears nothing, the owner is told why', async () => {
  const cases = [
    [{ mode: 'off' }, /switched off/],
    [{ facts: { form: { guestConfirmedCheckout: true } } }, /Checked out/],
    [{ facts: { guestTexts: ['Actually we changed our mind'] } }, /guest wrote again/],
    [{ rows: [other()] }, /own room has another booking/],
    [{ rows: [other({ roomNumber: '' })] }, /no room yet/],
  ];
  for (const [o, why] of cases) {
    const w = world(o);
    assert.equal(await w.run(), 'owner');
    assert.match(text(w), why);
    assert.equal(w.saves.length + w.guest.length, 0);
  }
  const wrote = world({ facts: { ownerWrote: true } });
  assert.equal(await wrote.run(), 'owner');
  assert.equal(wrote.alerts.length, 0, 'the owner is handling the chat: no alert');
  const thanks = world({ facts: { guestTexts: ['Thank you!'] } });
  assert.equal(await thanks.run(), 'moved');
});

test('MiniHotel not reachable before the change: tried again, then the owner gets it', async () => {
  const w = world();
  w.mhDown = true;
  assert.equal(await w.run(), 'agreed');
  assert.equal(await w.run(2), 'agreed');
  assert.equal(await w.run(10), 'owner');
  assert.match(text(w), /could not be reached/);
  assert.equal(w.alerts[0].urgent, true);
});

test('another booking lands after the change: the old checkout is put back, urgent alert, guest not told', async () => {
  const w = world();
  await w.run();
  w.rows.push(other());
  assert.equal(await w.run(4), 'undone');
  assert.deepEqual(w.saves, ['2027-12-16', '2027-12-15']);
  assert.equal(w.guest.length, 0);
  assert.equal(w.alerts[0].urgent, true);
  assert.match(text(w), /another booking.*put back to 15 December.*guest was not told/i);
});

test('another booking shows up in our own data before the confirmation: put back, guest not told', async () => {
  const w = world();
  await w.run();
  await w.run(4);
  w.synced();
  w.facts.bookings.push({ ...RES, reservationNumber: '2', checkin: '2027-12-15', checkout: '2027-12-18' });
  assert.equal(await w.run(4), 'undone');
  assert.equal(w.guest.length, 0);
});

test('a field other than the date changed, or our system never got the date: guest not told, urgent alert', async () => {
  const w = world();
  await w.run();
  w.mh.phone = '';
  assert.equal(await w.run(4), 'attention');
  assert.match(text(w), /phone/);
  assert.equal(w.alerts[0].urgent, true);
  const slow = world();
  await slow.run();
  await slow.run(4);
  assert.equal(await slow.run(20), 'verified');
  assert.equal(await slow.run(25), 'attention');
  assert.match(text(slow), /our system/);
  assert.equal(w.guest.length + slow.guest.length, 0);
});

test('a save that errors: looked up in MiniHotel, never sent twice', async () => {
  const lost = world({ onSave: async (w, p) => { w.mh.departure = p.rooms[0].checkOut; throw new Error('timeout'); } });
  assert.equal(await lost.run(), 'moved', 'it did go through');
  const refused = world({ onSave: async () => { throw new Error('MiniHotel refused the change'); } });
  assert.equal(await refused.run(), 'owner');
  assert.equal(refused.alerts[0].urgent, true);
  await refused.run(2);
  assert.equal(refused.saves.length, 1);
  const stuck = world({ doc: { status: 'moving' } });
  assert.equal(await stuck.run(), 'owner', 'a run that stopped before the change');
  assert.equal(stuck.saves.length, 0);
});

test('the confirmation does not reach the guest: urgent alert, not sent twice', async () => {
  const w = world({ doc: { status: 'verified', movedAtMs: T0 } });
  w.mh.departure = '2027-12-16';
  w.synced();
  w.guestFails = true;
  assert.equal(await w.run(1), 'attention');
  assert.match(text(w), /did not reach the guest/);
  await w.run(2);
  assert.equal(w.guest.length, 1);
  const crashed = world({ doc: { status: 'confirming' } });
  assert.equal(await crashed.run(), 'attention');
  assert.equal(crashed.guest.length, 0);
});

test('undo: the old checkout comes back; not when the booking was changed since', async () => {
  const w = world({ doc: { status: 'confirmed', ownerAction: 'undo' } });
  w.mh.departure = '2027-12-16';
  assert.equal(await w.run(), 'undone');
  assert.deepEqual(w.saves, ['2027-12-15']);
  assert.match(text(w), /Undone.*15 December.*Tell the guest/);
  const changed = world({ doc: { status: 'confirmed', ownerAction: 'undo' } });
  changed.mh.departure = '2027-12-18';
  assert.equal(await changed.run(), 'attention');
  assert.equal(changed.saves.length, 0);
});

test('after the confirmation the old date comes back (a Booking.com update): one urgent alert', async () => {
  const w = world({ doc: { status: 'confirmed', confirmedAtMs: T0 - 60 * MIN } });
  assert.equal(await w.run(), 'attention');
  assert.match(text(w), /checkout is 15 December again/);
  await w.run(2);
  assert.equal(w.alerts.length, 1);
});

test('the chat moved on after the change (the owner or the guest wrote): no confirmation, the owner decides', async () => {
  for (const change of [{ ownerWrote: true }, { guestTexts: ['Actually we leave tomorrow'] }]) {
    const w = world();
    await w.run();
    await w.run(4);
    w.synced();
    Object.assign(w.facts, change);
    assert.equal(await w.run(4), 'attention');
    assert.equal(w.guest.length, 0);
    assert.match(text(w), /was moved.*wrote in the chat.*undo it or tell the guest/i);
  }
});

test('a step another run is still taking is left alone; only an old one counts as stopped', async () => {
  for (const [status, field] of [['moving', 'movingAtMs'], ['confirming', 'confirmingAtMs'], ['undoing', 'undoingAtMs']]) {
    const w = world({ doc: { status, [field]: T0 - MIN } });
    assert.equal(await w.run(), status);
    assert.equal(w.alerts.length, 0);
    assert.notEqual(await w.run(10), status);
  }
});

test('Undo while MiniHotel is down: tried again, then an urgent alert', async () => {
  const w = world({ doc: { status: 'confirmed', ownerAction: 'undo' } });
  w.mh.departure = '2027-12-16';
  w.synced();
  w.mhDown = true;
  assert.equal(await w.run(), 'confirmed');
  assert.equal(await w.run(12), 'attention');
  assert.equal(w.alerts[0].urgent, true);
  assert.match(text(w), /not undone.*could not be reached/i);
  assert.equal(w.saves.length, 0);
});

test('the MiniHotel login is checked once a day while the switch is on, and a failure is one alert a day', async () => {
  const w = world({ doc: { status: 'done' } });
  w.health = null;
  await w.run();
  assert.equal(w.signIns, 1);
  assert.equal(w.health.okAtMs, T0);
  await w.run(60);
  assert.equal(w.signIns, 1, 'not again the same day');
  w.mhDown = true;
  await w.run(24 * 60);
  assert.equal(w.loginAlerts.length, 1);
  await w.run(2);
  assert.equal(w.signIns, 2, 'a failed check waits an hour');
  await w.run(61);
  assert.deepEqual([w.signIns, w.loginAlerts.length], [3, 1]);
  w.mhDown = false;
  await w.run(61);
  assert.equal(w.health.error, null);
  const off = world({ mode: 'off', doc: { status: 'done' } });
  off.health = null;
  await off.run();
  assert.equal(off.signIns, 0);
  assert.equal(w.saves.length, 0, 'it only reads');
});

test('cash record: one for every extension that stands, closed again by an undo', async () => {
  const w = world();
  await w.run();
  await w.run(4);
  assert.deepEqual(w.cash, [], 'not before the guest was told');
  w.synced();
  await w.run(4);
  await w.run(2);
  await w.run(12);
  assert.deepEqual(w.cash, [['create', 170]]);
  w.doc.ownerAction = 'undo';
  assert.equal(await w.run(2), 'undone');
  assert.deepEqual(w.cash.at(-1), ['cancel']);
  // The message failed, but the stay is extended: the cash is still due.
  const told = world({ doc: { status: 'attention', movedAtMs: T0 } });
  told.mh.departure = '2027-12-16';
  told.synced();
  await told.run();
  await told.run(12);
  assert.deepEqual(told.cash, [['create', 170]]);
  const old = world({ doc: { status: 'attention', movedAtMs: T0 } });
  await old.run();
  assert.deepEqual(old.cash, [], 'the checkout is the old one: nothing to collect');
});

// ---- 29 Dec 2026 (owner): manual mode, the owner extends in MiniHotel and runs the sync
const manual = (over = {}) => world({ minihotelOn: false, mode: 'manual', ...over, doc: { status: 'waiting_owner', agreedAtMs: T0, ...over.doc } });

test('manual: nothing until the sync shows the new checkout, then the confirmation and the cash record, never MiniHotel', async () => {
  const w = manual();
  w.health = null;
  assert.equal(await w.run(), 'waiting_owner');
  assert.equal(await w.run(180), 'waiting_owner');
  w.mh.departure = '2027-12-16';
  w.synced();
  assert.equal(await w.run(2), 'confirmed');
  assert.deepEqual(w.guest, ['Your stay is extended until 16 December, checkout is at 12:00. Please leave 170 GEL in cash in the apartment on your checkout day.']);
  assert.match(text(w), /New checkout 16 December\. 170 GEL cash to collect\. The guest was told\./);
  await w.run(2);
  assert.deepEqual(w.cash, [['create', 170]]);
  assert.equal(w.guest.length, 1);
  assert.equal(w.signIns, 0, 'no sign-in, no change and no daily login check');
  assert.equal(w.health, null);
});

test('manual: the owner already told the guest: no second message, the cash record is made', async () => {
  const w = manual();
  w.mh.departure = '2027-12-16';
  w.synced();
  w.ownerTexts = ['Done, your stay is extended until 16 December'];
  assert.equal(await w.run(), 'confirmed');
  assert.equal(w.guest.length, 0);
  await w.run(2);
  assert.equal(w.cash.length, 1);
  const other = manual();
  other.mh.departure = '2027-12-16';
  other.synced();
  other.ownerTexts = ['The wifi is on the page'];
  await other.run();
  assert.equal(other.guest.length, 1, 'a message about something else changes nothing');
});

test('manual: extended by more nights: not confirmed with the wrong date, the owner is told', async () => {
  const w = manual();
  w.mh.departure = '2027-12-18';
  w.synced();
  assert.equal(await w.run(), 'attention');
  assert.equal(w.guest.length, 0);
  assert.match(text(w), /18 December.*tell the guest yourself/);
});

test('manual: not extended by 10:00 on the checkout day: one reminder; closed in the evening; declined: no message', async () => {
  const w = manual();
  const until = (iso) => (Date.parse(iso) - w.now) / MIN;
  await w.run(until('2027-12-15T09:58:00+04:00'));
  assert.equal(w.alerts.length, 0);
  await w.run(until('2027-12-15T10:00:00+04:00'));
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0].pushOnly, true);
  assert.match(text(w), /checkout is today at 12:00.*not extended yet/);
  await w.run(4);
  assert.equal(w.alerts.length, 1);
  assert.equal(await w.run(until('2027-12-15T19:59:00+04:00')), 'waiting_owner', 'a late sync still confirms');
  assert.equal(await w.run(2), 'owner');
  assert.equal(w.guest.length, 0);
  const late = manual({ doc: { agreedAtMs: Date.parse('2027-12-15T11:00:00+04:00') } });
  await late.run((Date.parse('2027-12-15T11:02:00+04:00') - T0) / MIN);
  assert.equal(late.alerts.length, 0, 'agreed after 10:00: the first push is enough');
  const no = manual({ doc: { ownerAction: 'decline' } });
  assert.equal(await no.run(), 'stopped');
  assert.equal(no.guest.length + no.alerts.length, 0);
});

test('MiniHotel off: an extension left over from the automatic mode goes to the owner; Undo does nothing', async () => {
  const w = world({ minihotelOn: false, mode: 'manual' });
  assert.equal(await w.run(), 'owner');
  assert.equal(w.signIns, 0);
  const undo = world({ minihotelOn: false, mode: 'manual', doc: { status: 'confirmed', ownerAction: 'undo', cashAtMs: T0, watchedAtMs: T0 } });
  assert.equal(await undo.run(), 'confirmed');
  assert.equal(undo.signIns, 0);
});

test('manual: only "it is extended" from the owner counts as told; a message about checking it does not, and a skipped confirmation is reported', async () => {
  const run = async (t) => { const w = manual(); w.mh.departure = '2027-12-16'; w.synced(); w.ownerTexts = [t]; await w.run(); return w; };
  for (const t of ['We are checking the dates', 'The price is 170 GEL', 'We will confirm once it is extended', 'It is not extended yet', 'Your checkout is at 12:00', 'ვამოწმებთ გაგრძელებას', 'Is it extended?']) {
    assert.equal((await run(t)).guest.length, 1, t);
  }
  for (const t of ['Your stay is extended until 16 December', "Done, we've extended it", 'Extension confirmed', 'ჯავშანი გახანგრძლივდა']) {
    const w = await run(t);
    assert.equal(w.guest.length, 0, t);
    assert.equal(w.alerts.length, 1);
    assert.equal(w.alerts[0].pushOnly, true);
    assert.match(text(w), /You already told the guest, so the bot did not write again/);
  }
});

test('manual: extended by more nights: no cash record with the one-night price', async () => {
  const w = manual();
  w.mh.departure = '2027-12-18';
  w.synced();
  await w.run();
  await w.run(4);
  assert.equal(w.cash.length, 0);
});

test('cancelled after the move: the guest is not told, the owner is', async () => {
  const w = world({ doc: { status: 'verified', movedAtMs: T0 } });
  w.mh.departure = '2027-12-16'; w.synced();
  w.facts.reservation.status = 'CANCELLED';
  assert.equal(await w.run(), 'attention');
  assert.equal(w.guest.length, 0);
  assert.match(w.alerts.at(-1).issue, /booking is cancelled/);
});
test('manual mode: no reminder for a booking that is cancelled', async () => {
  const w = manual();
  w.deps.booking = async () => ({ checkout: null, ownerTexts: [] });
  await w.run((Date.parse('2027-12-15T10:02:00+04:00') - w.now) / MIN);
  assert.equal(w.alerts.length + w.guest.length, 0);
});
