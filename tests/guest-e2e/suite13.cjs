// Guest page, server mode: a whole stay never touches the database from the browser, and the server calls stay few.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const direct = page => page.evaluate(() => window.__DB.direct || 0);
const doc = (page, p) => page.evaluate(k => window.__DB.docs[k], p);
const guestOf = page => page.evaluate(() => Object.keys(window.__DB.docs).filter(k => k.startsWith('checkin_guests/')));
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const env = await h.open(browser, { apiOn: true, startIso: '2026-10-12T12:00:00Z' });
  const { page } = env;
  await h.register(env, { apiOn: true });
  await page.waitForFunction(() => /482913/.test(document.getElementById('hero-door-code')?.textContent || ''), null, { timeout: 15000 });
  assert.equal(await direct(page), 0);
  const [key] = await guestOf(page);
  const g = await doc(page, key);
  assert.equal(g.agreementSigned, true);
  assert.equal(g.contact, '+995555111222');
  ok('register: door code shown after check-in time, agreement saved, no direct database call');

  await page.evaluate(() => window.guestCheckedIn());
  await page.waitForTimeout(1000);
  assert.equal((await doc(page, key)).guestConfirmedCheckin, true);
  const link = await page.evaluate(() => window.buildCompanionLink());
  assert.match(link, /\?join=/);
  assert.ok((await doc(page, key)).companionToken);
  ok('"I have checked in" and the family link are saved through the server');

  const before = env.calls.length;
  await page.waitForTimeout(8000);
  const quiet = env.calls.slice(before);
  assert.ok(quiet.length <= 3, 'idle page keeps calling: ' + quiet.map(c => c.name + ' ' + (c.data.col || '')).join(', '));
  ok('an idle page makes almost no calls (no refetch loop)');

  // a second visit from the personal link shows the same stay
  const token = key.split('/')[1];
  const kept = await doc(page, key);   // the fake database starts again on a page load: put the record back
  await page.addInitScript(([k, v]) => { window.__DB.docs[k] = v; }, [key, kept]);
  await page.goto('http://test.local/checkin-guest.html?api=1&g=' + token);
  await page.waitForFunction(() => /482913/.test(document.getElementById('hero-door-code')?.textContent || ''), null, { timeout: 20000 });
  assert.equal(await direct(page), 0);
  assert.ok(!env.calls.some(c => c.name === 'guestData' && c.out.ok === false), JSON.stringify(env.calls.filter(c => c.name === 'guestData' && c.out.ok === false).map(c => [c.data.op, c.data.col])));
  ok('coming back by the personal link works; the server refused nothing the page asked');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' SERVER-MODE CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
