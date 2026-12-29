// Choosing a passport photo: it is sent at once, the guest is always told what happened, and big phone photos are made
// smaller first. Real server code, invented booking and pictures.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('assert');
const h = require('./e2e.cjs');
const T = '2026-10-12T06:00:00Z';
const IPHONES = [['iPhone SE', 375, 667], ['iPhone 15', 390, 844], ['iPhone 15 Pro Max', 430, 932]];
let browser, passed = 0, failed = 0;

async function check(name, opts, fn) {
  const env = await h.open(browser, { apiOn: true, startIso: T, ...opts });
  env.page.setDefaultTimeout(8000);
  env.page.on('filechooser', () => {});   // a tap on the box opens a picker that never answers, unless the test does
  try {
    if (opts.clock) await env.page.clock.install({ time: new Date(T) });
    await h.toPassportPage(env, { apiOn: true });
    await fn(env, env.page);
    assert.deepEqual(env.logs.filter(l => l.startsWith('PAGEERROR')), []);
    passed++; console.log('PASS ' + name);
  } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n')[0]}`); }
  await env.ctx.close();
}

const status = page => page.evaluate(() => { const e = document.getElementById('passport-scan-status'); return e && e.style.display !== 'none' ? e.innerText.trim() : ''; });
const says = (page, re) => page.waitForFunction(src => new RegExp(src).test(document.getElementById('passport-scan-status')?.innerText || ''), re.source);
const canContinue = page => page.evaluate(() => !document.getElementById('passport-continue-btn').disabled);
const skipShown = page => page.evaluate(() => document.getElementById('passport-skip-link').style.display !== 'none');
const uploads = env => env.calls.filter(c => c.name === 'passportUpload');
const choose = (page, name, mimeType, buffer, input = '#passport-input') => page.setInputFiles(input, { name, mimeType, buffer });
const fire = (page, event) => page.evaluate(ev => { const i = document.getElementById('passport-input'); if (ev === 'change') i.files = new DataTransfer().files; i.dispatchEvent(new Event(ev)); }, event);
const guest = page => page.evaluate(() => Object.entries(window.__DB.docs).find(([k]) => k.startsWith('checkin_guests/'))?.[1]);

// a real picture of a given size, made inside the page and handed to the input as the picker would
const choosePicture = (page, w, ht) => page.evaluate(async ([w, ht]) => {
  const c = document.createElement('canvas'); c.width = w; c.height = ht;
  const x = c.getContext('2d'); x.fillStyle = '#c8bfae'; x.fillRect(0, 0, w, ht); x.fillStyle = '#222'; x.font = `${w / 30}px sans-serif`; x.fillText('SPECIMEN - NOT A REAL DOCUMENT', w / 10, ht / 2);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  const dt = new DataTransfer(); dt.items.add(new File([blob], 'IMG_1.JPG', { type: 'image/jpeg' }));
  const input = document.getElementById('passport-input'); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
}, [w, ht]);

// what reached the server
const arrived = (page, call) => page.evaluate(async b64 => {
  const raw = atob(b64);
  const kind = raw.charCodeAt(0) === 0xff && raw.charCodeAt(1) === 0xd8 ? 'jpeg' : raw.slice(4, 8) === 'ftyp' ? 'heic' : raw.startsWith('%PDF') ? 'pdf' : 'other';
  let size = '';
  if (kind === 'jpeg') { const i = new Image(); i.src = 'data:image/jpeg;base64,' + b64; await i.decode(); size = i.naturalWidth + 'x' + i.naturalHeight; }
  return { kind, size, kb: Math.round(raw.length / 1024) };
}, call.data.data);

const heic = mb => { const b = Buffer.alloc(Math.round(mb * 1048576), 1); b.write('\x00\x00\x00\x18ftypheic', 0, 'latin1'); return b; };
// the upload waits until the test lets it go
const held = env => { let go; const gate = new Promise(r => { go = r; }); env.state.uploadReply = () => gate; return go; };

(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });

  for (const [phone, width, height] of IPHONES) {
    await check(`${phone}: "Uploading..." at once, then "Sent", and Continue does not upload again`, { viewport: { width, height } }, async (env, page) => {
      const letGo = held(env);
      await choosePicture(page, 4032, 3024);
      await says(page, /Uploading/);
      assert.equal(await canContinue(page), false, 'not before it is sent');
      const box = await page.locator('#passport-scan-status').boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width, 'the message is on the screen');
      assert.ok(await page.evaluate(w => document.documentElement.scrollWidth <= w, width), 'no sideways scroll');
      letGo(undefined);
      await says(page, /^Sent/);
      assert.equal(await canContinue(page), true);
      assert.equal((await page.locator('#page-passport').innerText()).match(/Sent|Uploading/g).length, 1, 'said once, not twice');
      assert.deepEqual([uploads(env).length, (await arrived(page, uploads(env)[0])).size], [1, '2000x1500']);
      await page.click('#passport-continue-btn');
      await page.waitForFunction(() => document.getElementById('page-home')?.classList.contains('active'), null, { timeout: 20000 });
      assert.equal(uploads(env).length, 1, 'sent once');
      assert.equal((await guest(page)).passportUrl, uploads(env)[0].out.path);
    });
  }

  await check('a 48 megapixel photo is made small before it is sent, both ways up', {}, async (env, page) => {
    for (const [w, ht, want] of [[8064, 6048, '2000x1500'], [6048, 8064, '1500x2000']]) {
      const before = uploads(env).length;
      await choosePicture(page, w, ht);
      await says(page, /^Sent/);
      const a = await arrived(page, uploads(env)[before]);
      assert.deepEqual([a.kind, a.size, a.kb < 1500], ['jpeg', want, true]);
    }
  });

  await check('a HEIC this browser cannot open is sent as it is, for the server to open', {}, async (env, page) => {
    await choose(page, 'IMG_1.HEIC', 'image/heic', heic(2));
    await says(page, /^Sent/);
    assert.deepEqual(await arrived(page, uploads(env)[0]), { kind: 'heic', size: '', kb: 2048 });
  });

  // Apple's engine "opens" a damaged HEIC and draws nothing (the server would keep a green square); a see-through picture does the same here
  await check('a picture that opens but draws nothing is not sent: the guest is told', {}, async (env, page) => {
    await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 600; c.height = 400; c.getContext('2d');
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'x.png', { type: 'image/png' }));
      const input = document.getElementById('passport-input'); input.files = dt.files; input.dispatchEvent(new Event('change'));
    });
    await says(page, /^Sent|could not be read/);
    assert.match(await status(page), /could not be read.*Take Photo.*screenshot/);
    assert.deepEqual([uploads(env).length, await canContinue(page), await skipShown(page)], [0, false, true]);
  });

  await check('a see-through screenshot with writing on it arrives black on white', {}, async (env, page) => {
    await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 600; c.height = 400; const x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(250, 150, 100, 100);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'x.png', { type: 'image/png' }));
      const input = document.getElementById('passport-input'); input.files = dt.files; input.dispatchEvent(new Event('change'));
    });
    await says(page, /^Sent/);
    const corner = await page.evaluate(async b64 => { const i = new Image(); i.src = 'data:image/jpeg;base64,' + b64; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); return [x.getImageData(5, 5, 1, 1).data[0], x.getImageData(300, 200, 1, 1).data[0]]; }, uploads(env)[0].data.data);
    assert.ok(corner[0] > 240 && corner[1] < 20, String(corner));
  });

  await check('a photo that is too large says so and what to do, and nothing is sent', {}, async (env, page) => {
    await choose(page, 'IMG_1.HEIC', 'image/heic', heic(12));
    await says(page, /Photo too large - try Take Photo or a screenshot/);
    assert.deepEqual([uploads(env).length, await canContinue(page), await skipShown(page)], [0, false, true]);
    assert.ok(await page.locator('#passport-scan-status svg path').count() > 0, 'a warning mark, not an empty circle');
    assert.equal(await page.evaluate(() => document.getElementById('toast').classList.contains('show')), false, 'one message, not a second one over the buttons');
  });

  await check('the picker hands back nothing: the guest is told', {}, async (env, page) => {
    await fire(page, 'change');
    await says(page, /No photo received\. .*Take Photo.*screenshot/);
    assert.deepEqual([uploads(env).length, await canContinue(page)], [0, false]);
  });

  await check('the picker is closed with nothing: the guest is told; after "Sent" closing it changes nothing', {}, async (env, page) => {
    await fire(page, 'cancel');
    await says(page, /No photo received/);
    await choosePicture(page, 1200, 900);
    await says(page, /^Sent/);
    await fire(page, 'cancel');
    await fire(page, 'change');
    assert.deepEqual([await status(page), await canContinue(page)], ['Sent. Now tap Continue below.', true]);
  });

  await check('the picker never answers at all: after a while the page says what to try', { clock: true }, async (env, page) => {
    await page.click('#passport-zone');
    assert.equal(await status(page), '');
    await page.clock.fastForward(25000);
    await says(page, /Take Photo.*screenshot/);
    await choosePicture(page, 1200, 900);   // and if the photo does turn up, it is taken
    await says(page, /^Sent/);
  });

  await check('an empty photo is not called received', {}, async (env, page) => {
    await choose(page, 'IMG_2.HEIC', 'image/heic', Buffer.alloc(0));
    await says(page, /could not be read/);
    assert.deepEqual([uploads(env).length, await canContinue(page)], [0, false]);
    assert.doesNotMatch(await page.locator('#passport-zone').innerText(), /selected|Sent/);
  });

  await check('a file the server cannot read says so; choosing again works', {}, async (env, page) => {
    await choose(page, 'x.jpg', 'image/jpeg', Buffer.from('this is not a picture at all'));
    await says(page, /could not be read/);
    assert.deepEqual([await canContinue(page), await skipShown(page)], [false, true]);
    assert.equal(await page.evaluate(() => document.getElementById('passport-input').value), '', 'the same photo can be chosen again');
    await choosePicture(page, 1200, 900);
    await says(page, /^Sent/);
    assert.deepEqual([await canContinue(page), await skipShown(page)], [true, false]);
  });

  await check('every refusal and a broken connection has its own clear message', {}, async (env, page) => {
    for (const [reply, expected] of [
      [{ ok: false, errorCode: 'TOO_LARGE', message: 'x' }, /too large/],
      [{ ok: false, errorCode: 'RATE_LIMITED', message: 'x' }, /Too many tries.*WhatsApp/],
      [{ ok: false, errorCode: 'UNAVAILABLE', message: 'x' }, /cannot be sent right now.*WhatsApp/],
      [{ ok: false, errorCode: 'FORBIDDEN', message: 'x' }, /reload this page and find your booking again/],
      [{ __error: { code: 'unavailable', message: 'x' } }, /Check your internet/],
    ]) {
      env.state.uploadReply = async () => reply;
      await choosePicture(page, 800, 600);
      await says(page, expected);
      assert.equal(await canContinue(page), false);
      assert.equal(await skipShown(page), reply.errorCode !== 'FORBIDDEN', 'Skip is offered when it can work');
    }
  });

  await check('an upload that never answers ends with a message, not a spinner', { clock: true }, async (env, page) => {
    let asked; const reached = new Promise(r => { asked = r; });
    env.state.uploadReply = () => { asked(); return new Promise(() => {}); };
    await choosePicture(page, 800, 600);
    await says(page, /Uploading/);
    await reached;   // the minute is counted from the moment the server is asked
    await page.clock.fastForward(61000);
    await says(page, /Check your internet/);
  });

  await check('a Hebrew phone is told in Hebrew, until the guest picks a language', { locale: 'he-IL' }, async (env, page) => {
    await fire(page, 'change');
    await says(page, /[\u0590-\u05FF]{3}/);
    await choosePicture(page, 800, 600);
    await says(page, /^נשלח/);
    for (const [l, word] of [['ru', /^Отправлено\. .*ниже/], ['ka', /^გაგზავნილია\. .*ღილაკს/], ['ar', /^تم الإرسال\. .*أدناه/], ['en', /^Sent\. Now tap Continue below\.$/]]) {
      await page.evaluate(l => window.setLang(l), l);
      await says(page, word);
    }
  });

  await check('an English phone gets English', { locale: 'en-GB' }, async (env, page) => {
    await choosePicture(page, 800, 600);
    await says(page, /^Sent/);
    assert.doesNotMatch(await page.locator('#page-passport').innerText(), /[\u0590-\u05FF]/);
  });

  await check('a phone that never finishes reading the photo: a message, not a spinner', { clock: true }, async (env, page) => {
    await page.evaluate(() => { window.__reads = 0; FileReader.prototype.readAsDataURL = function () { window.__reads++; }; });
    await choosePicture(page, 800, 600);
    await page.waitForFunction(() => window.__reads > 0);
    await page.clock.fastForward(31000);
    await says(page, /could not be read/);
    assert.equal(uploads(env).length, 0);
  });

  await check('a new search while the photo is still being made ready: the old photo is not sent at all', {}, async (env, page) => {
    await page.evaluate(() => { const real = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (...a) { setTimeout(() => real.apply(this, a), 1500); }; });
    await choosePicture(page, 800, 600);
    await says(page, /Uploading/);
    await page.evaluate(() => window.searchReservation());
    await page.waitForTimeout(3000);
    assert.equal(uploads(env).length, 0);
  });

  await check('a second photo while the first is still going: the second one counts', {}, async (env, page) => {
    let letFirstGo, calls = 0;
    env.state.uploadReply = () => (++calls === 1 ? new Promise(r => { letFirstGo = r; }) : undefined);
    await choosePicture(page, 1000, 700);
    await says(page, /Uploading/);
    await page.waitForTimeout(300);
    await choosePicture(page, 900, 600);
    await says(page, /^Sent/);
    const second = uploads(env)[0].out.path;
    letFirstGo({ ok: true, path: 'passport_uploads/old/old' });
    await page.waitForTimeout(400);
    await page.click('#passport-continue-btn');
    await page.waitForFunction(() => document.getElementById('page-home')?.classList.contains('active'), null, { timeout: 20000 });
    assert.equal((await guest(page)).passportUrl, second);
  });

  await check('searching again forgets the earlier photo', {}, async (env, page) => {
    await choosePicture(page, 800, 600);
    await says(page, /^Sent/);
    await page.evaluate(() => window.searchReservation());
    await page.waitForFunction(() => !document.getElementById('page-passport').classList.contains('active'));
    assert.deepEqual([await status(page), await canContinue(page)], ['', false]);
  });

  await check('a PDF is sent as it is', {}, async (env, page) => {
    await choose(page, 'id.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n% invented test file\n'));
    await says(page, /^Sent/);
    assert.equal((await arrived(page, uploads(env)[0])).kind, 'pdf');
  });

  await check('a new photo after the owner rejected one: progress and failure stay on the banner', { clock: true }, async (env, page) => {
    await choosePicture(page, 800, 600);
    await says(page, /^Sent/);
    await page.click('#passport-continue-btn');
    await page.waitForFunction(() => document.getElementById('page-home')?.classList.contains('active'), null, { timeout: 20000 });
    await page.evaluate(() => { const k = Object.keys(window.__DB.docs).find(x => x.startsWith('checkin_guests/')); window.__DBAPI.set(k, { passportScanResult: { overrideByAdmin: false } }, true); });
    await page.clock.fastForward(31000);
    await page.waitForSelector('#passport-warning-banner');
    const banner = () => page.locator('#passport-warning-banner').innerText();
    const letGo = held(env);
    await choose(page, 'p.jpg', 'image/jpeg', h.TINY_JPG, '#reupload-passport');
    await page.waitForFunction(() => /Uploading/.test(document.getElementById('passport-warning-banner')?.innerText || ''));
    letGo({ __error: { code: 'unavailable', message: 'x' } });
    await page.waitForFunction(() => /Check your internet/.test(document.getElementById('passport-warning-banner')?.innerText || ''));
    await page.clock.fastForward(8000);
    assert.match(await banner(), /Check your internet/, 'still there a while later');
    env.state.uploadReply = null;
    await choose(page, 'p.jpg', 'image/jpeg', h.TINY_JPG, '#reupload-passport');
    await page.waitForFunction(() => !document.getElementById('passport-warning-banner'));
  });

  // the owner rejected the photo: the guest is on the home page with the red banner
  const poll = page => page.clock.fastForward(31000);
  const verdict = (page, ok) => page.evaluate(ok => { const k = Object.keys(window.__DB.docs).find(x => x.startsWith('checkin_guests/')); window.__DBAPI.set(k, { passportScanResult: { overrideByAdmin: ok } }, true); }, ok);
  const rejected = async page => {
    await choosePicture(page, 800, 600);
    await says(page, /^Sent/);
    await page.click('#passport-continue-btn');
    await page.waitForFunction(() => document.getElementById('page-home')?.classList.contains('active'), null, { timeout: 20000 });
    await verdict(page, false);
    await poll(page);
    await page.waitForSelector('#passport-warning-banner');
  };
  const again = (page) => choose(page, 'p.jpg', 'image/jpeg', h.TINY_JPG, '#reupload-passport');
  const bannerSays = (page, re) => page.waitForFunction(src => new RegExp(src).test(document.getElementById('passport-warning-banner')?.innerText || ''), re.source);

  await check('two new photos from the banner: the newer one is kept, however late the older one finishes', { clock: true }, async (env, page) => {
    await rejected(page);
    let letFirstGo, calls = 0;
    env.state.uploadReply = () => (++calls === 1 ? new Promise(r => { letFirstGo = r; }) : undefined);
    await again(page);
    await bannerSays(page, /Uploading/);
    await page.waitForTimeout(400);
    await again(page);
    await page.waitForFunction(() => !document.getElementById('passport-warning-banner'));
    const newer = uploads(env).at(-1).out.path;
    letFirstGo({ ok: true, path: 'passport_uploads/oldoldold/oldoldold' });
    await page.waitForTimeout(600);
    assert.equal((await guest(page)).passportUrl, newer);
  });

  await check('closing the picker while the new photo is going keeps "Uploading..."', { clock: true }, async (env, page) => {
    await rejected(page);
    env.state.uploadReply = () => new Promise(() => {});
    await again(page);
    await bannerSays(page, /Uploading/);
    await page.evaluate(() => window.reuploadNotChosen());
    assert.match(await page.locator('#passport-warning-banner').innerText(), /Uploading/);
  });

  await check('an old failure does not come back under a later rejection', { clock: true }, async (env, page) => {
    await rejected(page);
    env.state.uploadReply = async () => ({ __error: { code: 'unavailable', message: 'x' } });
    await again(page);
    await bannerSays(page, /Check your internet/);
    await verdict(page, true);
    await poll(page);
    await page.waitForFunction(() => !document.getElementById('passport-warning-banner'));
    await verdict(page, false);
    await poll(page);
    await page.waitForSelector('#passport-warning-banner');
    assert.doesNotMatch(await page.locator('#passport-warning-banner').innerText(), /Check your internet/);
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
