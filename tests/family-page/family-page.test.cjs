'use strict';
// The family page at phone width, served with the site's real headers, with the real function logic behind it (invented
// key and code). Start the website locally first:  firebase emulators:start --only hosting --project demo-maxela
//   PLAYWRIGHT_PATH=... CHROME_PATH=... BASE=<the address it prints> [SHOTS=dir] node tests/family-page/family-page.test.cjs
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { createHandler } = require('../../familypage-functions/handler');

const ROOT = path.join(__dirname, '../..');
const BASE = process.env.BASE || 'http://127.0.0.1:5000';
const API = 'https://europe-west1-sleepy-5c962.cloudfunctions.net/familypage';
const KEY = 'f'.repeat(40) + 'A_-';
const LINK = `${BASE}/family?k=${KEY}`;

const results = [];
const check = async (name, work) => {
  try { await work(); results.push(true); console.log(`PASS ${name}`); } catch (e) { results.push(false); console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`); }
};

async function open(browser, { url = LINK, data, key = KEY, down = false, hangFirst = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Tbilisi' });
  const page = await context.newPage();
  const world = { key, down, data: data || { display_code: '482913', qr_code: '556677', updatedAt: String(Date.now() - 3600e3) }, calls: [], elsewhere: [], errors: [] };
  const handle = createHandler({ readKey: async () => world.key, readElevator: async () => world.data, noteOpened: async () => {} });
  page.on('pageerror', (e) => world.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (404|503)/.test(m.text())) world.errors.push(m.text()); });
  await context.route('**/*', async (route) => {
    const req = route.request();
    if (req.url().startsWith(BASE)) return route.continue();
    if (req.url() !== API) { world.elsewhere.push(req.url()); return route.abort(); }
    world.calls.push({ method: req.method(), url: req.url(), body: req.postData(), headers: await req.allHeaders() });
    if (world.down) return route.abort('failed');
    if (hangFirst && world.calls.length === 1) return;        // never answered
    const res = { code: 200, headers: {}, body: '' };
    res.set = (k, v) => { res.headers[k] = v; return res; };
    res.status = (s) => { res.code = s; return res; };
    res.json = (b) => { res.body = JSON.stringify(b); res.headers['content-type'] = 'application/json'; return res; };
    res.end = () => res;
    await handle({ method: req.method(), rawBody: req.postDataBuffer(), headers: {}, ip: '203.0.113.1' }, res);
    return route.fulfill({ status: res.code, headers: res.headers, body: res.body });
  });
  await page.clock.install();
  const response = await page.goto(url);
  return { page, context, world, response };
}

const text = (page) => page.locator('body').innerText();
const until = async (page, words) => page.waitForFunction((w) => document.body.innerText.includes(w), words, { timeout: 4000 });
const qrShown = (page) => page.evaluate(() => [...document.querySelectorAll('#qr canvas, #qr img')].some((e) => e.getBoundingClientRect().width > 150));
const tick = async (page, ms) => { await page.clock.fastForward(ms); await page.waitForTimeout(300); };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });

  await check('the page is sent with a locked-down set of headers', async () => {
    const { response, context } = await open(browser);
    const h = response.headers();
    const csp = h['content-security-policy'] || '';
    for (const part of ["default-src 'none'", `connect-src ${API}`, 'sandbox allow-scripts', "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(csp.includes(part), `CSP lacks ${part}: ${csp}`);
    assert.match(h['cache-control'], /no-store/);
    assert.match(h['x-robots-tag'] || '', /noindex/);
    assert.equal(h['referrer-policy'], 'no-referrer');
    await context.close();
  });

  await check('the page carries the same lock inside itself, for any address that misses the headers', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'family.html'), 'utf8');
    const inside = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/) || [])[1] || '';
    const { response, context } = await open(browser);
    const parts = (csp) => csp.split(';').map((x) => x.trim()).filter((x) => x && !/^(sandbox|frame-ancestors)/.test(x)).sort();
    assert.deepEqual(parts(inside), parts(response.headers()['content-security-policy'] || ''));
    await context.close();
  });

  await check('the right link shows the code, the QR and when it was updated', async () => {
    const { page, context, world } = await open(browser);
    await until(page, '482913');
    assert.match(await text(page), /Updated \d{1,2} \w{3,4}, \d{2}:\d{2}/);
    assert.ok(await qrShown(page), 'no QR');
    assert.deepEqual(world.errors, []);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'family-ok.png') });
    await context.close();
  });

  await check('it loads nothing else and sends only the key, in the body, with nothing attached', async () => {
    const { page, context, world } = await open(browser);
    await until(page, '482913');
    assert.deepEqual(world.elsewhere, []);
    assert.equal(world.calls.length, 1);
    const c = world.calls[0];
    assert.deepEqual([c.method, c.url, c.body], ['POST', API, KEY]);
    assert.equal(c.headers.referer, undefined);
    assert.equal(c.headers.cookie, undefined);
    assert.equal(c.headers.authorization, undefined);
    const html = fs.readFileSync(path.join(ROOT, 'family.html'), 'utf8');
    assert.ok(!/<script[^>]+src=|<link[^>]+href=|firebase|gstatic|googleapis|firestore/i.test(html), 'the page refers to something outside itself');
    await context.close();
  });

  await check('it runs walled off from the rest of the site', async () => {
    const { page, context } = await open(browser);
    await until(page, '482913');
    assert.equal(await page.evaluate(() => window.origin), 'null');
    for (const what of ['localStorage', 'document.cookie', 'indexedDB.open("x")']) {
      assert.equal(await page.evaluate((w) => { try { eval(w); return 'allowed'; } catch (e) { return 'refused'; } }, what), 'refused', what);
    }
    await context.close();
  });

  await check('a wrong key shows nothing but says the link does not work, and stops asking', async () => {
    const { page, context, world } = await open(browser, { url: `${BASE}/family?k=${'z'.repeat(43)}` });
    await until(page, 'This link does not work');
    assert.ok(!(await text(page)).includes('482913'));
    assert.ok(!(await qrShown(page)));
    await tick(page, 5 * 60000);
    assert.equal(world.calls.length, 1);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'family-wrong.png') });
    await context.close();
  });

  await check('no key or a mangled key: the same message, without asking the server', async () => {
    for (const q of ['', '?k=', '?k=abc', `?k=${KEY}extra`]) {
      const { page, context, world } = await open(browser, { url: `${BASE}/family${q}` });
      await until(page, 'This link does not work');
      assert.equal(world.calls.length, 0, q);
      await context.close();
    }
  });

  await check('a new code appears by itself within a minute', async () => {
    const { page, context, world } = await open(browser);
    await until(page, '482913');
    world.data = { display_code: '777000', qr_code: '111222', updatedAt: String(Date.now()) };
    await tick(page, 61000);
    await until(page, '777000');
    assert.ok(await qrShown(page));
    await context.close();
  });

  await check('when you make a new link, an open old page wipes the code', async () => {
    const { page, context, world } = await open(browser);
    await until(page, '482913');
    world.key = 'n'.repeat(43);
    await tick(page, 61000);
    await until(page, 'This link does not work');
    assert.ok(!(await text(page)).includes('482913'));
    assert.ok(!(await qrShown(page)));
    await context.close();
  });

  await check('the warning starts at 24 and a half hours, like on the guest page', async () => {
    for (const [minutes, warned] of [[24 * 60, false], [24 * 60 + 40, true]]) {
      const { page, context } = await open(browser, { data: { display_code: '482913', qr_code: '1', updatedAt: String(Date.now() - minutes * 60e3) } });
      await until(page, '482913');
      assert.equal((await page.innerText('body')).includes('more than a day old'), warned, `${minutes} minutes old`);
      await context.close();
    }
  });

  await check('an old code is marked as possibly not working', async () => {
    const { page, context } = await open(browser, { data: { display_code: '482913', qr_code: '1', updatedAt: String(Date.now() - 27 * 3600e3) } });
    await until(page, 'more than a day old');
    await context.close();
  });

  await check('no connection: says so, keeps trying, and recovers', async () => {
    const { page, context, world } = await open(browser, { down: true });
    await until(page, 'Could not load');
    world.down = false;
    await tick(page, 61000);
    await until(page, '482913');
    assert.ok(!(await text(page)).includes('Could not load'));
    await context.close();
  });

  await check('a request that never answers does not stop the page refreshing', async () => {
    const { page, context, world } = await open(browser, { hangFirst: true });
    await tick(page, 21000);
    await until(page, 'Could not load');
    await tick(page, 61000);
    await until(page, '482913');
    assert.equal(world.calls.length, 2);
    await context.close();
  });

  await check('rubbish in the open elevator database is shown as plain text, nothing runs', async () => {
    const { page, context, world } = await open(browser, { data: { display_code: '<img src=x onerror=1>', qr_code: '<script>1</script>', updatedAt: 'x' } });
    await until(page, '<img src=x onerror=1');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#code img').length), 0);
    assert.deepEqual(world.elsewhere, []);
    await context.close();
  });

  await check('fits the phone: no sideways scroll, no blue, no emoji', async () => {
    const { page, context } = await open(browser);
    await until(page, '482913');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    assert.ok(!/\p{Extended_Pictographic}/u.test(await text(page)));
    const blue = await page.evaluate(() => [...document.querySelectorAll('body, body *')].flatMap((e) => ['color', 'backgroundColor', 'borderTopColor'].map((p) => getComputedStyle(e)[p]))
      .filter((c) => { const [r, g, b, a = 1] = (c.match(/[\d.]+/g) || []).map(Number); return a > 0 && b > r + 30 && b > g + 15; }));
    assert.deepEqual(blue, []);
    await context.close();
  });

  await browser.close();
  console.log(`\n${results.filter(Boolean).length} passed, ${results.filter((r) => !r).length} failed`);
  process.exit(results.every(Boolean) ? 0 : 1);
})();
