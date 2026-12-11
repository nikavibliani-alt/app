// Cleaner page, server mode: marking a room done and opening the door goes through the server; no direct database call.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const TOKEN = '1'.repeat(32);
const DOCS = {
  ['hk_staff_links/' + TOKEN]: { active: true, name: 'Nino', teamIds: ['a'] },
  'checkin_admin/config': { hkSettings: { teams: [{ id: 'a', label: 'A', roomCodes: ['6-1', '6-2'] }] } },
  'checkin_rooms/6-2': { displayName: 'Maxela 6-2', site: 'shartava', active: true },
  'reservations/STAY1': { roomCode: '6-2', checkin: '2026-10-10', checkout: '2026-10-13', guest: 'Cy Stays', phone: '+995 555 333 444', status: 'OK' },
  'reservations/STAY2': { roomCode: '6-2', checkin: '2026-10-13', checkout: '2026-10-16', guest: 'Cy Stays', phone: '+995 555 333 444', status: 'OK' },
  'checkin_rooms/6-1': { displayName: 'Maxela 6-1', site: 'shartava', active: true },
  'checkin_apartments/6-1': { normalCapacity: 3, doorCode: '4321#' },
  'reservations/OUT': { roomCode: '6-1', checkin: '2026-10-10', checkout: '2026-10-13', guest: 'Ada Test', phone: '+995 555 111 222', status: 'OK' },
  'reservations/IN': { roomCode: '6-1', checkin: '2026-10-13', checkout: '2026-10-16', guest: 'Bo Test', phone: '+34 600 000 000', status: 'OK' },
  ['checkin_guests/' + 'b'.repeat(32)]: { aptId: '6-1', arrivalDate: '2026-10-13', checkoutDate: '2026-10-16', name: 'Bo Test', contact: '+34 600 000 000', matchedReservationId: 'IN' },
};
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const env = await h.open(browser, { apiOn: true, startIso: '2026-10-13T08:00:00Z' });
  const { page } = env;
  await page.addInitScript(d => { Object.assign(window.__DB.docs, d); localStorage.setItem('hk_lang', 'en'); }, DOCS);
  await page.goto('http://test.local/cleaner.html?s=' + TOKEN);
  await page.waitForFunction(() => document.querySelectorAll('.card .room, .hk-card .hk-card__room').length >= 1, null, { timeout: 25000 });
  await page.waitForTimeout(1000);
  assert.equal(await page.evaluate(() => window.__DB.direct || 0), 0);
  const sent = JSON.stringify(env.calls.map(c => c.out));
  assert.ok(!/555 111|600 000|4321/.test(sent), 'phones or codes were sent to the cleaner page');
  assert.ok(!/Ada Test|Bo Test|Cy Stays|b{32}|333 444|555333444/.test(sent), 'a name or a guest page key was sent to the cleaner page');
  assert.equal(await page.evaluate(() => (document.body.innerText.match(/Same guest continues/g) || []).length), 1);
  ok('the board loads through the server; no name, phone, page key or door code is sent, and the same-guest label shows');
  await page.evaluate(() => window.toggleHkDone ? window.toggleHkDone('6-1', '2026-10-13') : document.querySelector('[data-act="done"]').click());
  await page.waitForTimeout(2000);
  const docs = await page.evaluate(() => window.__DB.docs);
  assert.equal(docs['hk_status/6-1_2026-10-13'].done, true);
  assert.equal(docs['hk_status/6-1_2026-10-13'].doneBy, 'Nino');
  assert.equal(docs['checkin_guests/' + 'b'.repeat(32)].manualUnlock, true);
  assert.ok(!env.calls.some(c => c.name === 'staffData' && c.out.ok === false), JSON.stringify(env.calls.filter(c => c.name === 'staffData' && c.out.ok === false).map(c => [c.data.op, c.data.col])));
  ok('"Done" is saved with the cleaner\'s name and opens the door for today\'s arrival');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' CLEANER SERVER-MODE CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
