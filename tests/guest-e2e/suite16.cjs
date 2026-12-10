// Passports are private: the guest saves only the file's path; the admin opens it with its login.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const OLD = 'https://firebasestorage.googleapis.com/v0/b/sleepy-5c962.firebasestorage.app/o/passport_uploads%2Fold%2Ffile?alt=media&token=t';
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  let env = await h.open(browser, { apiOn: true, startIso: '2026-10-12T06:00:00Z' });
  await h.register(env, { apiOn: true });
  const saved = await env.page.evaluate(() => Object.entries(window.__DB.docs).filter(([k]) => k.startsWith('checkin_guests/')).map(([, v]) => v.passportUrl));
  assert.match(saved[0], /^passport_uploads\//);
  ok('check-in stores the private file path, not a link');
  await env.ctx.close();

  env = await h.open(browser, { apiOn: false, startIso: '2026-10-12T06:00:00Z', viewport: { width: 1200, height: 900 } });
  await env.page.addInitScript(old => {
    const base = { aptId: '6-1', isPrimaryGuest: true, arrivalDate: '2026-10-12', checkoutDate: '2026-10-15', matchedReservationId: '007004961_001' };
    window.__DB.docs['checkin_guests/' + 'a'.repeat(32)] = { ...base, name: 'New Upload', passportUrl: 'passport_uploads/new/file' };
    window.__DB.docs['checkin_guests/' + 'b'.repeat(32)] = { ...base, name: 'Old Link', passportUrl: old };
  }, OLD);
  await env.page.goto('http://test.local/checkin-admin.html');
  await env.page.waitForFunction(() => typeof window.openDetail === 'function' && typeof window.showPassport === 'function', null, { timeout: 20000 });
  await env.page.waitForTimeout(1500);
  for (const [id, path] of [['a', 'passport_uploads/new/file'], ['b', 'passport_uploads/old/file']]) {
    await env.page.evaluate(g => window.openDetail(g), id.repeat(32));
    await env.page.waitForTimeout(600);
    assert.equal(await env.page.evaluate(() => window.__DB.blobReads?.length || 0), id === 'a' ? 0 : 1, 'nothing is fetched until asked');
    await env.page.evaluate(() => window.showPassport());
    await env.page.waitForFunction(() => /^data:image\/jpeg/.test(document.querySelector('#pp-view img')?.getAttribute('src') || ''), null, { timeout: 10000 });
    assert.equal(await env.page.evaluate(() => window.__DB.blobReads.at(-1)), path);
  }
  ok('admin: "Check passport" opens new paths and old links alike, through the signed-in storage read');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' PRIVATE PASSPORT CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
