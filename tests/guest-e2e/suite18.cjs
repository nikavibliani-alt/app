// Admin sign-ins: each sign-in is reported with this browser's device id, and the list shows time, device, IP and country.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const env = await h.open(browser, { apiOn: false, startIso: '2026-10-12T06:00:00Z', viewport: { width: 390, height: 844 } });
  await env.page.goto('http://test.local/checkin-admin.html');
  await env.page.waitForFunction(() => typeof window.switchTab === 'function', null, { timeout: 20000 });
  await env.page.waitForTimeout(1200);
  const reports = env.calls.filter(c => c.name === 'adminSignIn');
  assert.equal(reports.length, 1);
  assert.deepEqual([reports[0].data.page, reports[0].auth], ['admin', 'Bearer owner-token']);
  assert.match(reports[0].data.device, /^[0-9a-f]{32}$/);
  ok('admin: the sign-in is reported with this browser\'s device id');
  await env.page.evaluate(() => window.switchTab('signins'));
  await env.page.waitForFunction(() => /Windows, Chrome/.test(document.getElementById('signins-list').innerText), null, { timeout: 10000 });
  const text = await env.page.evaluate(() => document.getElementById('signins-list').innerText);
  for (const part of ['Refused', 'New device', '203.0.113.7', 'Germany', 'country unknown', '12 Oct 2026', '09:00', 'device abc123']) assert.ok(text.includes(part), part + ' in ' + text);
  const more = await env.page.evaluate(() => { window.switchTab('more'); return document.getElementById('more-list-ops').innerText; });
  assert.match(more, /Admin sign-ins/);
  ok('admin: More has "Admin sign-ins" with time, device, IP and country');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' SIGN-IN CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
