// The "check-in details" page asks the server: codes only once the guest is let in, nothing read directly.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const TOKEN = 'a'.repeat(32);
async function open(browser, startIso, query = '?apt=6-1') {
  const env = await h.open(browser, { apiOn: true, startIso });
  await env.page.addInitScript(t => {
    window.__DB.docs['checkin_guests/' + t] = { isPrimaryGuest: true, matchedReservationId: '007004961_001', aptId: '6-1', arrivalDate: '2026-10-12', checkoutDate: '2026-10-15' };
    localStorage.setItem('maxela_guest_id', t);
  }, TOKEN);
  await env.page.goto('http://test.local/checkin-details.html' + query);
  await env.page.waitForFunction(() => getComputedStyle(document.getElementById('app')).display !== 'none', null, { timeout: 20000 });
  await env.page.waitForTimeout(800);
  return env;
}
const read = env => env.page.evaluate(() => ({ text: document.getElementById('page-body').innerText, html: document.body.innerHTML, direct: window.__DB.direct || 0 }));
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  let env = await open(browser, '2026-10-12T06:00:00Z');
  let r = await read(env);
  assert.ok(/not available|Available from/i.test(r.text), r.text.slice(0, 200));
  assert.ok(!/482913|4321|2468/.test(r.html));
  assert.equal(r.direct, 0);
  ok('before check-in: locked, no code anywhere in the page, nothing read directly');
  await env.ctx.close();
  env = await open(browser, '2026-10-12T12:00:00Z');
  r = await read(env);
  assert.ok(/482913/.test(r.text), r.text.slice(0, 300));
  assert.equal(r.direct, 0);
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  ok('after check-in time: the door code is shown');
  await env.ctx.close();
  env = await open(browser, '2026-10-12T12:00:00Z', '?apt=6-1&preview=true');
  r = await read(env);
  assert.ok(/0000#/.test(r.text) && !/482913|4321/.test(r.html));
  ok('preview shows placeholders only');
  console.log('\nALL ' + passed + ' DETAILS-PAGE CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
