// Click tests for the admin's MiniHotel card at iPhone width, with Firebase faked (owner already signed in).
// Run: PLAYWRIGHT_PATH=/path/to/playwright CHROME_PATH=/path/to/chrome node tests/admin-minihotel/admin-minihotel.test.cjs
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const fs = require('fs'), path = require('path');
const stubs = require('./stubs.cjs');
const ROOT = path.resolve(__dirname, '../..');
const MIME = {'.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'};
const SHOTS = process.env.SHOTS || '';

let BROWSER, passed = 0, failed = 0;
const min = 60000;

async function open({status, control, query = '?tab=minihotel'} = {}) {
  const ctx = await BROWSER.newContext({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true});
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.route(/^https?:\/\/(?!test\.local)/, (r) => {
    const u = r.request().url();
    const lib = u.includes('gstatic.com/firebasejs') && Object.keys(stubs).find((k) => u.includes(k + '.js'));
    return lib ? r.fulfill({contentType: 'text/javascript', body: stubs[lib]}) : r.abort();
  });
  await page.route('http://test.local/**', (r) => {
    const p = new URL(r.request().url()).pathname, f = ROOT + p;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return r.fulfill({body: fs.readFileSync(f), contentType: MIME[path.extname(f)] || 'application/octet-stream'});
    return r.fulfill({status: 404, body: ''});
  });
  await page.addInitScript(([st, ct]) => {
    const dates = (o) => { for (const k of Object.keys(o || {})) { const v = o[k]; if (v && v.__ago !== undefined) o[k] = new Date(Date.now() - v.__ago); else if (v && typeof v === 'object') dates(v); } return o; };
    window.__FS = {docs: {}, writes: [], listeners: [], failWrites: false};
    if (st) window.__FS.docs['mac_runner/status'] = dates(st);
    if (ct) window.__FS.docs['mac_runner/control'] = dates(ct);
  }, [status || null, control || null]);
  await page.goto('http://test.local/checkin-admin.html' + query);
  await page.waitForFunction(() => typeof window.switchTab === 'function');
  page.setDefaultTimeout(5000);
  return {ctx, page, errors};
}

async function test(name, opts, fn) {
  const env = await open(opts);
  try {
    await fn(env.page);
    assert.deepStrictEqual(env.errors, [], 'errors in the page');
    passed++; console.log('PASS ' + name);
  } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n')[0]}`); }
  await env.ctx.close();
}

const online = (over = {}) => ({heartbeatAt: {__ago: 10000}, addonSeen: true, signedIn: 'yes', ...over});
const card = (page) => page.locator('#minihotel-root');
const writes = (page) => page.evaluate(() => window.__FS.writes.filter((w) => w.path.startsWith('mac_runner/')));
const has = async (page, text) => card(page).getByText(text, {exact: false}).first().waitFor();

(async () => {
  BROWSER = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {});

  await test('a Mac that is off says since when, and that bookings are not syncing', {status: online({heartbeatAt: {__ago: 45 * min}})}, async (page) => {
    await has(page, 'Mac offline since');
    assert.match(await card(page).innerText(), /Mac offline since .*\d\d:\d\d - bookings not syncing/);
  });

  await test('a Mac that is on and signed in', {status: online()}, async (page) => {
    await has(page, 'Mac online');
    await has(page, 'Signed in to MiniHotel');
    assert.strictEqual(await page.locator('#header-title').innerText(), 'MiniHotel');
  });

  await test('the button sends one run request and says it is starting', {status: online()}, async (page) => {
    await page.getByRole('button', {name: 'Run MiniHotel jobs'}).tap();
    await has(page, 'Starting.');
    const w = await writes(page);
    assert.deepStrictEqual(w.map((x) => [x.path, x.merge, Object.keys(x.data).sort()]), [['mac_runner/control', true, ['runRequestedAt', 'updatedAt']]]);
  });

  await test('the switch turns automatic on and off', {status: online(), control: {auto: false}}, async (page) => {
    const box = page.getByRole('checkbox', {name: 'Automatic while the Mac is on'});
    await box.waitFor({state: 'attached'});
    await page.locator('#minihotel-root .switch-track').tap();
    await page.waitForFunction(() => window.__FS.docs['mac_runner/control']?.auto === true);
    assert.strictEqual(await box.isChecked(), true);
    await page.locator('#minihotel-root .switch-track').tap();
    await page.waitForFunction(() => window.__FS.docs['mac_runner/control']?.auto === false);
  });

  await test('a sign-out says what to do, and the page follows the Mac live', {status: online()}, async (page) => {
    await has(page, 'Signed in to MiniHotel');
    await page.evaluate(() => { window.__FS.docs['mac_runner/status'] = {...window.__FS.docs['mac_runner/status'], signedIn: 'needs', needsReason: 'human check'}; window.__FS.emit('mac_runner/status'); });
    await has(page, 'Needs sign-in: MiniHotel shows the human check');
    await has(page, 'Open MiniHotel in Chrome on your Mac and sign in');
  });

  await test('results in plain words, with the list differences', {status: online({
    lastRun: {at: {__ago: 60 * min}, ok: true, summary: '2 new bookings, 15 prices changed.', differences: []},
    lastAuto: {at: {__ago: 5 * min}, ok: false, summary: "No booking changes. Cleaners' list: 1 difference.", differences: ['2027-12-24 0-1 checkout']}})}, async (page) => {
    await has(page, '2 new bookings, 15 prices changed.');
    await has(page, '24 Dec, room 0-1: checkout');
    const text = await card(page).innerText();
    assert.ok(text.indexOf('Last automatic check') < text.indexOf('Last run from your button'), 'newest first');
  });

  await test('a write that fails says so and leaves the button usable', {status: online()}, async (page) => {
    await has(page, 'Mac online');
    await page.evaluate(() => { window.__FS.failWrites = true; });
    await page.getByRole('button', {name: 'Run MiniHotel jobs'}).tap();
    await page.getByText('Not sent', {exact: false}).waitFor();
    assert.strictEqual(await page.getByRole('button', {name: 'Run MiniHotel jobs'}).isEnabled(), true);
  });

  await test('it is in the More menu and offered in the tab bar layout', {status: online(), query: '?tab=more'}, async (page) => {
    await page.locator('#more-list-ops button', {hasText: 'MiniHotel'}).tap();
    await has(page, 'Mac online');
    await page.evaluate(() => window.switchTab('navsettings'));
    await page.evaluate(() => window.addNavSlot());
    assert.ok((await page.locator('#pane-navsettings').innerHTML()).includes('MiniHotel'));
  });

  await test('fits the phone: no sideways scroll, no blue, no emoji', {status: online({
    signedIn: 'needs', needsReason: 'signed out',
    lastRun: {at: {__ago: min}, ok: false, summary: 'Stopped: you are signed out or MiniHotel wants the human check.', differences: []}}),
    control: {auto: true, runRequestedAt: {__ago: 1000}}}, async (page) => {
    await has(page, 'Needs sign-in');
    const look = await page.evaluate(() => ({
      wide: document.documentElement.scrollWidth,
      colors: [...document.querySelectorAll('#minihotel-root *')].flatMap((e) => { const s = getComputedStyle(e); return [s.color, s.backgroundColor, s.borderColor]; }),
      text: document.getElementById('minihotel-root').innerText,
    }));
    assert.ok(look.wide <= 390, 'page is ' + look.wide + ' wide');
    const blue = look.colors.filter((c) => { const [r, g, b, a = 1] = (c.match(/[\d.]+/g) || []).map(Number); return a > 0 && b > r + 40 && b > g + 20; });
    assert.deepStrictEqual(blue, []);
    assert.doesNotMatch(look.text, /\p{Extended_Pictographic}/u);
    if (SHOTS) await page.screenshot({path: `${SHOTS}/minihotel-needs.png`, fullPage: true});
  });

  if (SHOTS) {
    await test('screenshot: all well', {status: online({
      lastRun: {at: {__ago: 30 * min}, ok: true, summary: "2 new bookings, 15 prices changed. Cleaners' list matches MiniHotel.", differences: []},
      lastAuto: {at: {__ago: 4 * min}, ok: true, summary: "No booking changes. Cleaners' list matches MiniHotel.", differences: []}}), control: {auto: true}},
    async (page) => { await has(page, 'Mac online'); await page.screenshot({path: `${SHOTS}/minihotel-ok.png`, fullPage: true}); });
    await test('screenshot: offline', {status: online({heartbeatAt: {__ago: 130 * min},
      lastAuto: {at: {__ago: 135 * min}, ok: false, summary: "1 cancelled. Cleaners' list: 2 differences.", differences: ['2027-12-24 0-1 checkout', '2027-12-24 0-1 cleaning list']}}), control: {auto: true}},
    async (page) => { await has(page, 'Mac offline'); await page.screenshot({path: `${SHOTS}/minihotel-offline.png`, fullPage: true}); });
  }

  await BROWSER.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
