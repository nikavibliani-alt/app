// What a guest sees around the passport upload: who sees it, how long it is kept, and "Sent" instead of the photo.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
let passed = 0; const ok = n => { passed++; console.log('PASS ' + n); };
const UNDER = 'Only the owner of Maxela Apartments sees this photo. It is kept locked for 120 days after you leave, then deleted.';
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const env = await h.open(browser, { apiOn: true, startIso: '2026-10-12T06:00:00Z' });
  await env.page.addInitScript(() => {   // note every short message and every picture the preview is ever given
    window.__said = []; window.__previews = 0;
    document.addEventListener('DOMContentLoaded', () => {
      const toast = document.getElementById('toast'), preview = document.getElementById('passport-preview');
      new MutationObserver(() => window.__said.push(toast.textContent)).observe(toast, { childList: true, characterData: true, subtree: true });
      new MutationObserver(() => { window.__previews++; window.__last = preview.getAttribute('src'); }).observe(preview, { attributes: true, attributeFilter: ['src'] });
    });
  });
  await h.register(env, { apiOn: true });
  const seen = await env.page.evaluate(() => ({
    under: document.getElementById('t-privacy-b').textContent, said: window.__said, last: window.__last,
    src: document.getElementById('passport-preview').getAttribute('src'), shown: document.getElementById('passport-preview').style.display,
    accept: document.getElementById('passport-input').accept, page: document.body.innerText,
  }));
  assert.equal(seen.under, UNDER);
  assert.ok(seen.said.includes('Sent'), 'says "Sent": ' + seen.said.join(' / '));
  assert.ok(!seen.src && seen.shown === 'none' && !seen.last, 'the photo is gone from the page once sent');
  assert.match(seen.accept, /application\/pdf/);
  assert.ok(!/30 days/.test(seen.page));
  ok('guest page: says who sees the photo and how long it is kept, then only "Sent"');
  assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
  console.log('\nALL ' + passed + ' GUEST PHOTO CHECKS PASSED');
  await browser.close();
})().catch(e => { console.error('FAIL', e && (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
