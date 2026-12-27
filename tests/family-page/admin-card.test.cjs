// Click tests for the admin's "Family link" card at iPhone width, with Firebase faked (owner already signed in).
// Run: PLAYWRIGHT_PATH=/path/to/playwright CHROME_PATH=/path/to/chrome node tests/family-page/admin-card.test.cjs
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const fs = require('fs'), path = require('path');
const base = require('../admin-minihotel/stubs.cjs');
const ROOT = path.resolve(__dirname, '../..');
const MIME = {'.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'};
const SHOTS = process.env.SHOTS || '';

// The same stand-ins, plus: a second, named database keeps its documents apart ("familypage:..."), writes can be refused
// per database, and the main database is the unnamed one.
const swap = (text, from, to) => { assert.ok(text.includes(from), 'stub changed: ' + from); return text.replace(from, to); };
const stubs = {...base, 'firebase-firestore': swap(swap(swap(swap(base['firebase-firestore'],
  'export const getFirestore = () => ({});', "export const getFirestore = (app, id) => ({ __db: id || '' });"),
  'export const doc = (a, ...s) => ({ path: a && a.__col ? [a.__col, ...s].join(\'/\') : s.join(\'/\') });',
  "export const doc = (a, ...s) => ({ path: (a && a.__db ? a.__db + ':' : '') + (a && a.__col ? [a.__col, ...s].join('/') : s.join('/')) });"),
  // an offline phone answers from its empty cache; listeners may be given options before the callback
  'ref: { path: p }, metadata: {} });', 'ref: { path: p }, metadata: { fromCache: !!S.offline } });'),
  'export const onSnapshot = (r, cb) => { const l = { r, cb };', "export const onSnapshot = (r, a, b) => { const cb = typeof a === 'function' ? a : b; const l = { r, cb };")};

const LINK = 'familypage:family/link', LOG = 'familypage:family/log';
const KEY = 'a'.repeat(43);
const URL_OF = (k) => 'https://app.maxelaapartments.com/family?k=' + k;
let BROWSER, passed = 0, failed = 0;

async function test(name, {docs = {}, clipboard = true, offline = false, query = '?tab=elevator'} = {}, fn) {
  const ctx = await BROWSER.newContext({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true});
  const page = await ctx.newPage();
  const errors = [], dialogs = [];
  let answer = true;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', (d) => { dialogs.push(d.message()); answer ? d.accept() : d.dismiss(); });
  await page.route(/^https?:\/\/(?!test\.local)/, (r) => {
    const u = r.request().url();
    const lib = u.includes('gstatic.com/firebasejs') && Object.keys(stubs).find((k) => u.includes(k + '.js'));
    return lib ? r.fulfill({contentType: 'text/javascript', body: stubs[lib]}) : r.abort();
  });
  await page.route('http://test.local/**', (r) => {
    const f = ROOT + new URL(r.request().url()).pathname;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return r.fulfill({body: fs.readFileSync(f), contentType: MIME[path.extname(f)] || 'application/octet-stream'});
    return r.fulfill({status: 404, body: ''});
  });
  await page.addInitScript(([seed, canCopy, isOffline]) => {
    window.__FS = {docs: {}, writes: [], listeners: [], failWrites: false, offline: isOffline};
    for (const [p, d] of Object.entries(seed)) {
      for (const [k, v] of Object.entries(d)) if (v && v.__ago !== undefined) d[k] = new Date(Date.now() - v.__ago);
      window.__FS.docs[p] = d;
    }
    window.__copied = null;
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (t) => { if (!canCopy) throw new Error('refused'); window.__copied = t; }}});
  }, [docs, clipboard, offline]);
  try {
    await page.goto('http://test.local/checkin-admin.html' + query);
    await page.waitForFunction(() => typeof window.switchTab === 'function');
    page.setDefaultTimeout(5000);
    await fn(page, {dialogs, say: (v) => { answer = v; }});
    assert.deepStrictEqual(errors, [], 'errors in the page');
    passed++; console.log('PASS ' + name);
  } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n')[0]}`); }
  await ctx.close();
}

const card = (page) => page.locator('#family-card');
const has = (page, text) => card(page).getByText(text, {exact: false}).first().waitFor();
const copyBtn = (page) => card(page).getByRole('button', {name: 'Copy link'});
const newBtn = (page) => card(page).getByRole('button', {name: 'New family link'});
const writes = (page) => page.evaluate(() => window.__FS.writes.filter((w) => w.path.includes('family')).map((w) => ({path: w.path, key: w.data.key, fields: Object.keys(w.data).sort()})));
const made = {[LINK]: {key: KEY, createdAt: {__ago: 3600000}}};

(async () => {
  BROWSER = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {});

  await test('with no link yet it says so, and only offers to make one', {}, async (page) => {
    await has(page, 'No link yet');
    assert.ok(await copyBtn(page).isDisabled());
    assert.ok(await newBtn(page).isEnabled());
  });

  await test('with no connection it does not claim there is no link, or offer to replace it', {offline: true}, async (page) => {
    await page.waitForTimeout(300);
    assert.ok(!(await card(page).innerText()).includes('No link yet'));
    assert.ok(await newBtn(page).isDisabled());
    await page.evaluate((k) => { window.__FS.offline = false; window.__FS.docs['familypage:family/link'] = {key: k, createdAt: new Date()}; window.__FS.emit('familypage:family/link'); }, KEY);
    await has(page, 'Link is ready');
    assert.ok(await newBtn(page).isEnabled());
  });

  await test('making the first link saves a long random key in the family database only', {}, async (page, {dialogs}) => {
    await has(page, 'No link yet');
    await newBtn(page).tap();
    await has(page, 'Link is ready');
    const w = await writes(page);
    assert.deepStrictEqual(w.map((x) => [x.path, x.fields]), [[LINK, ['createdAt', 'key']]]);
    assert.match(w[0].key, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(new Set(w[0].key).size > 15, 'not random');
    assert.deepStrictEqual(dialogs, []);
  });

  await test('Copy link puts the whole link on the clipboard', {docs: made}, async (page) => {
    await has(page, 'Link is ready');
    await copyBtn(page).tap();
    await page.waitForFunction(() => window.__copied);
    assert.strictEqual(await page.evaluate(() => window.__copied), URL_OF(KEY));
  });

  await test('if the phone will not copy, the link is shown to copy by hand', {docs: made, clipboard: false}, async (page) => {
    await has(page, 'Link is ready');
    await copyBtn(page).tap();
    await card(page).locator('input').waitFor();
    assert.strictEqual(await card(page).locator('input').inputValue(), URL_OF(KEY));
  });

  await test('a new link asks first, and saying no changes nothing', {docs: made}, async (page, {dialogs, say}) => {
    await has(page, 'Link is ready');
    say(false);
    await newBtn(page).tap();
    await page.waitForTimeout(200);
    assert.match(dialogs[0], /old one stops working/);
    assert.deepStrictEqual(await writes(page), []);
    say(true);
    await newBtn(page).tap();
    await page.waitForFunction(() => window.__FS.writes.some((w) => w.path.includes('family')));
    const w = await writes(page);
    assert.strictEqual(w.length, 1);
    assert.notStrictEqual(w[0].key, KEY);
  });

  await test('it says when the link was last opened, not counting the old link', {docs: {...made, [LOG]: {lastOpenedAt: {__ago: 60000}}}}, async (page) => {
    await has(page, 'Last opened');
    await page.evaluate(() => { window.__FS.docs['familypage:family/log'] = {lastOpenedAt: new Date(Date.now() - 7200000)}; window.__FS.emit('familypage:family/log'); });
    await has(page, 'Not opened yet');
  });

  await test('a save that fails says so and leaves the buttons usable', {}, async (page) => {
    await has(page, 'No link yet');
    await page.evaluate(() => { window.__FS.failWrites = true; });
    await newBtn(page).tap();
    await page.getByText('Not saved', {exact: false}).waitFor();
    assert.ok(await newBtn(page).isEnabled());
  });

  await test('opening the Elevator tab later works too, and the code card is still there', {query: '?tab=stay', docs: made}, async (page) => {
    await page.evaluate(() => window.switchTab('elevator'));
    await has(page, 'Link is ready');
    await page.locator('#elev-card').waitFor();
  });

  await test('fits the phone: no sideways scroll, no blue, no emoji', {docs: made}, async (page) => {
    await has(page, 'Link is ready');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    assert.ok(!/\p{Extended_Pictographic}/u.test(await card(page).innerText()));
    const blue = await page.evaluate(() => [...document.querySelectorAll('#family-card, #family-card *')].flatMap((e) => ['color', 'backgroundColor', 'borderTopColor'].map((p) => getComputedStyle(e)[p]))
      .filter((c) => { const [r, g, b, a = 1] = (c.match(/[\d.]+/g) || []).map(Number); return a > 0 && b > r + 30 && b > g + 15; }));
    assert.deepStrictEqual(blue, []);
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, 'family-card.png')});
  });

  await BROWSER.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
