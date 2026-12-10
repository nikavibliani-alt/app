// Passports are private: the guest saves only the file's path; the admin opens it with its login.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const OLD = 'https://firebasestorage.googleapis.com/v0/b/sleepy-5c962.firebasestorage.app/o/passport_uploads%2Fold11111%2Ffile1111?alt=media&token=t';
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  let env = await h.open(browser, { apiOn: true, startIso: '2026-10-12T06:00:00Z' });
  await h.register(env, { apiOn: true });
  const saved = await env.page.evaluate(() => Object.entries(window.__DB.docs).filter(([k]) => k.startsWith('checkin_guests/')).map(([, v]) => v.passportUrl));
  assert.match(saved[0], /^passport_uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
  const sent = await env.page.evaluate(() => window.__DB.uploads);
  assert.ok(sent.length === 1 && sent[0].type === 'image/jpeg', 'stored once, by the server');
  ok('check-in stores the private file path, not a link');
  await env.ctx.close();

  env = await h.open(browser, { apiOn: false, startIso: '2026-10-12T06:00:00Z', viewport: { width: 1200, height: 900 } });
  await env.page.addInitScript(old => {
    const base = { aptId: '6-1', isPrimaryGuest: true, arrivalDate: '2026-10-12', checkoutDate: '2026-10-15', matchedReservationId: '007004961_001' };
    window.__DB.docs['checkin_guests/' + 'a'.repeat(32)] = { ...base, name: 'New Upload', passportUrl: 'passport_uploads/new11111/file1111' };
    window.__DB.docs['checkin_guests/' + 'b'.repeat(32)] = { ...base, name: 'Old Link', passportUrl: old };
  }, OLD);
  await env.page.goto('http://test.local/checkin-admin.html');
  await env.page.waitForFunction(() => typeof window.openDetail === 'function' && typeof window.showPassport === 'function', null, { timeout: 20000 });
  await env.page.waitForTimeout(1500);
  const links = () => env.calls.filter(c => c.name === 'passportLink');
  for (const [id, path, n] of [['a', 'passport_uploads/new11111/file1111', 1], ['b', 'passport_uploads/old11111/file1111', 2]]) {
    await env.page.evaluate(g => window.openDetail(g), id.repeat(32));
    await env.page.waitForTimeout(600);
    assert.equal(links().length, n - 1, 'no link is asked for until "Check passport"');
    await env.page.evaluate(() => window.showPassport());
    await env.page.waitForFunction(() => /^https:\/\/files\.test\/passportFile\?t=/.test(document.querySelector('#pp-view img')?.getAttribute('src') || ''), null, { timeout: 10000 });
    assert.deepEqual([links().at(-1).data.path, links().at(-1).data.guestId], [path, id.repeat(32)]);
  }
  ok('admin: "Check passport" asks the server for a short link, for new paths and old links alike');

  await env.page.evaluate(() => window.atUnitStepPhoto('6-1', 'step1', { files: [new File([new Uint8Array([255, 216, 255])], 'door.jpg', { type: 'image/jpeg' })] }));
  await env.page.waitForTimeout(800);
  const up = await env.page.evaluate(() => ({ path: window.__DB.uploads.at(-1)?.path, url: window.__DB.docs['checkin_apartments/6-1']?.stepPhotos?.step1 }));
  assert.match(up.path, /^site_media\/maxela\/6-1\/steps\/\d+-[a-z0-9]+\.jpg$/);
  assert.match(up.url, /site_media/);
  assert.ok(!env.blocked.some(u => /cloudinary/.test(u)), 'nothing goes to Cloudinary');
  ok('admin: apartment photos are saved to our own storage');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' PRIVATE PASSPORT CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
