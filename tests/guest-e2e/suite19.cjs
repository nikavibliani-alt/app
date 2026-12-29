// Admin "Stay extensions" (one extra night by the bot): the switch, the cards, approve and undo. Invented data.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
const SHOT = process.env.SHOT_DIR || '';
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };

const NOW = Date.parse('2026-10-13T06:00:00Z');
const x = (id, min, status, extra) => ({ ['stay_extensions/' + id]: { status, guestName: 'Test Guest ' + id, roomCode: '6-4', checkout: '2026-10-14', newCheckout: '2026-10-15', price: 170, offeredAtMs: NOW - min * 60000, dueMs: NOW + 9 * 60000, ...extra } });
const DOCS = Object.assign({ 'globals/config': { botMode: 'available' } },
  x('A', 10, 'agreed'), x('B', 20, 'waiting_owner'), x('C', 30, 'confirmed', { movedAtMs: NOW }), x('D', 40, 'attention', { movedAtMs: NOW, reason: 'The checkout was moved, but something else in the booking changed too (phone): check it in MiniHotel.' }), x('E', 50, 'owner', { reason: 'own_room_taken' }));

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const env = await h.open(browser, { apiOn: false, startIso: '2026-10-13T06:00:00Z', viewport: { width: 390, height: 844 } });
  const { page } = env;
  await page.addInitScript(() => localStorage.setItem('maxela_admin_authed', 'yes_' + Date.now()));
  await page.addInitScript(d => Object.assign(window.__DB.docs, d), DOCS);
  const asked = [];
  page.on('dialog', async d => { asked.push(d.message()); await d.accept(); });
  // adminAction (cash_list, cash_collected) as the server answers it
  await page.addInitScript(() => {
    const cash = [{ id: 'c1', roomCode: '6-4', guestFirstName: 'Anna', checkout: '2026-10-13', amount: 170, currency: 'GEL', status: 'not_found', statusBy: 'Test Cleaner', statusAtMs: Date.parse('2026-10-13T05:40:00Z') },
      { id: 'c2', roomCode: '7-1', guestFirstName: 'Mark', checkout: '2026-10-15', amount: 150, currency: 'GEL', status: 'open', statusBy: 'bot', statusAtMs: 1 }];
    window.__calls = [];
    window.__adminAction = d => { window.__calls.push(d); if (d.actionType === 'cash_collected') cash.splice(cash.findIndex(c => c.id === d.payload.id), 1); return { ok: true, errorCode: 'OK', message: 'ok', data: { records: cash.map(c => ({ ...c })) } }; };
  });
  await page.goto('http://test.local/checkin-admin.html?ext=B');
  await page.waitForFunction(() => document.querySelectorAll('#extensions-root .card').length === 5, null, { timeout: 25000 });
  await page.waitForTimeout(800);
  const text = () => page.evaluate(() => document.getElementById('extensions-root').innerText);
  const doc = id => page.evaluate(i => window.__DB.docs[i], id);
  ok('an alert opens the page with every extension');
  assert.equal(await page.locator('.bot-mode[aria-pressed=true]').innerText().then(t => t.split('\n')[0]), 'Off');
  ok('the switch is off unless it was turned on');
  if (SHOT) await page.screenshot({ path: SHOT + '/ext-top.png', fullPage: true });

  await page.click('#extensions-root button:has-text("You extend, the bot confirms")');
  await page.waitForTimeout(400);
  assert.equal((await doc('globals/config')).autoExtendMode, 'manual');
  assert.equal((await doc('globals/config')).botMode, 'available', 'other settings stay');
  for (const name of ['Ask me first', 'Automatic']) assert.equal(await page.locator(`#extensions-root button:has-text("${name}")`).isDisabled(), true, name);
  assert.match(await text(), /Not available now: MiniHotel's sign-in check blocks the bot\./);
  ok('manual mode saves; Ask me first and Automatic are not available');

  assert.match(await text(), /Extend the stay in MiniHotel to 15 Oct, then run the sync/);
  assert.equal(await page.locator('#extensions-root button:has-text("Undo")').count(), 0, 'nothing the bot could undo');
  await page.click('button:has-text("Do not extend")');
  await page.waitForTimeout(500);
  assert.equal((await doc('stay_extensions/B')).ownerAction, 'decline');
  assert.match(asked.at(-1), /please write to them/);
  assert.match(await text(), /up to 2 minutes/);
  ok('what to do is on the card; Do not extend asks, then leaves a note for the bot');
  if (SHOT) await page.screenshot({ path: SHOT + '/ext-after.png', fullPage: true });

  const cash = () => page.locator('#cash-list').innerText();
  assert.match(await cash(), /170 GEL · 6-4[\s\S]*Not found[\s\S]*Anna, checkout 13 Oct\. Test Cleaner did not find it, 09:40\.[\s\S]*150 GEL · 7-1[\s\S]*Not due yet/);
  await page.locator('.cash-row', { hasText: '6-4' }).locator('button').click();
  await page.waitForFunction(() => document.querySelectorAll('.cash-row').length === 1);
  assert.match(asked.at(-1), /Collected 170 GEL from 6-4\?/);
  assert.deepEqual(await page.evaluate(() => window.__calls.find(c => c.actionType === 'cash_collected').payload), { id: 'c1' });
  ok('open cash: who and when, and Collected takes it off the list');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(wide, false);
  const blue = await page.evaluate(() => [...document.querySelectorAll('#extensions-root *')].some(e => { const m = getComputedStyle(e).color.match(/\d+/g).map(Number); return m[2] > m[0] + 40 && m[2] > m[1] + 20; }));
  assert.equal(blue, false);
  assert.deepStrictEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  ok('fits a phone, no blue, no page errors');
  console.log(`\nALL ${passed} STAY EXTENSION CHECKS PASSED`);
  await browser.close();
})().catch(e => { console.error('FAIL', e.message.split('\n').slice(0, 6).join(' | ')); process.exit(1); });
