// Admin sign-in: nothing is read from the database until the owner signs in with Google.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const reads = page => page.evaluate(() => (window.__DB.reads || 0));
const state = page => page.evaluate(() => {
  const vis = id => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none' && e.getClientRects().length > 0; };
  return { lock: vis('lock-screen'), button: vis('admin-signin'), app: vis('app'), msg: document.getElementById('lock-error')?.textContent || '', color: getComputedStyle(document.getElementById('admin-signin')).color, cards: document.querySelectorAll('#stay-list .card').length, listeners: window.__DB.listeners.length };
});
async function open(browser, user) {
  const env = await h.open(browser, { apiOn: false, startIso: '2026-10-13T06:00:00Z' });
  await env.page.addInitScript(u => { window.__AUTH_USER = u; }, user);
  await env.page.goto('http://test.local/checkin-admin.html');
  await env.page.waitForTimeout(3500);
  return env;
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  let env = await open(browser, null);
  let s = await state(env.page);
  assert.deepStrictEqual([s.lock, s.button, s.app, s.listeners, s.cards], [true, true, false, 0, 0]);
  assert.strictEqual(s.color, 'rgb(255, 255, 255)', 'the button sets its own text colour');
  ok('signed out: only the Google button; no database listener is opened');
  if (process.env.SHOT) await env.page.screenshot({ path: process.env.SHOT });
  await env.page.evaluate(() => { window.__AUTH_NEXT = { uid: 'x', email: 'someone@gmail.com', emailVerified: true }; });
  await env.page.click('#admin-signin');
  await env.page.waitForTimeout(800);
  s = await state(env.page);
  assert.match(s.msg, /has no admin access/);
  assert.deepStrictEqual([s.lock, s.app, s.listeners], [true, false, 0]);
  ok('another Google account is refused and signed out; still nothing read');
  await env.page.evaluate(() => { window.__AUTH_NEXT = undefined; });
  await env.page.click('#admin-signin');
  await env.page.waitForFunction(() => window.__DB.listeners.length > 3, null, { timeout: 20000 });
  await env.page.waitForTimeout(1500);
  s = await state(env.page);
  assert.deepStrictEqual([s.lock, s.app], [false, true]);
  ok('the owner signs in: the admin opens and loads');
  // Give access goes to the server with the login, and no password
  env.page.on('dialog', d => d.accept());
  await env.page.evaluate(() => window.unlockGuest('some-guest'));
  await env.page.waitForTimeout(800);
  const call = env.calls.find(c => c.name === 'adminAction');
  assert.ok(call, 'adminAction was called');
  assert.deepStrictEqual([call.data.actionType, 'password' in call.data], ['force_unlock', false]);
  ok('Give access calls the server with no password');
  assert.deepStrictEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log(`\nALL ${passed} ADMIN SIGN-IN CHECKS PASSED`);
  await browser.close();
})().catch(e => { console.error('FAIL', e.message.split('\n').slice(0, 4).join(' | ')); process.exit(1); });
