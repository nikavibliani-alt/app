const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const fs = require('fs');
const assert = require('assert');
const stubs = require('./stubs.cjs');
const api = require('../../pipeline-functions/controllers/guestApi.js');
const regc = require('../../pipeline-functions/controllers/guestRegister.js');
const gate = require('../../pipeline-functions/controllers/guestData.js');
const staff = require('../../pipeline-functions/controllers/staffData.js');
const passport = require('../../pipeline-functions/controllers/passport.js');
const proof = require('../../pipeline-functions/lib/guest-proof.js');
const SECRET = 'e2e-secret';
const ROOT = require('path').join(__dirname, '../..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

const SEED = () => ({
  'reservations/007004961_001': { reservationNumber: '007004961_001', roomCode: '6-1', checkin: '2026-10-12', checkout: '2026-10-15', status: 'OK', guest: 'Ahmed Ali', phone: '+995 555 111 222', email: 'ahmed@example.com', bookingId: 'HMABC12345', source: 'booking', tuyaPassword: '482913' },
  'reservations/007005000_001': { reservationNumber: '007005000_001', roomCode: 'tab-1', checkin: '2026-10-12', checkout: '2026-10-14', status: 'OK', guest: 'Maria Garcia', phone: '+34 600 000 000', email: 'maria@example.com', bookingId: 'HMZZZ99999', source: 'booking', tuyaPassword: '135790' },
  'checkin_apartments/6-1': { propertyName: 'Maxela 6-1', address: '1 Test St', floorLabel: 'Floor 6', checkInTime: '15:00', checkOutTime: '12:00', doorCode: '4321#', wifiName: 'MaxelaWifi', wifiPass: 'secretwifi', instructions: 'Use the code at the door', photos: [], photoCaptions: [], tuyaDeviceId: 'DEV123' },
  'checkin_apartments/tab-1': { propertyName: 'Freedom 1', address: '2 Test St', checkInTime: '14:00', doorCode: '5555#', wifiName: 'W3', wifiPass: 'p3' },
  'globals/elevator_code': { code: '2468', updatedAt: { seconds: 1760245200, nanoseconds: 0 } },
  'checkin_admin/config': {},
});
const PHOTO_KEY = require('crypto').randomBytes(32);
const SECRET_STRINGS = ['4321', 'MaxelaWifi', 'secretwifi', '482913', 'DEV123', '2468', '5555', '135790', 'Maria', 'ahmed@example.com', '555 111'];
// a tiny valid JPEG
// a real 8x8 picture: it must have pixels, a picture that draws nothing is refused by the page
const TINY_JPG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAA/9k=', 'base64');

function tbilisi(iso) { const tb = new Date(new Date(iso).getTime() + 4 * 3600e3); return { today: tb.toISOString().slice(0, 10), hour: tb.getUTCHours(), minute: tb.getUTCMinutes() }; }

async function open(browser, { apiOn, startIso, viewport, locale }) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 390, height: 844 }, hasTouch: true, isMobile: true, ...(locale ? { locale } : {}) });
  const page = await ctx.newPage();
  const logs = [], calls = [], blocked = [];
  const state = { counters: {}, failures: [], clock: tbilisi(startIso) };
  page.on('console', m => logs.push(m.type() + ': ' + m.text()));
  page.on('pageerror', e => logs.push('PAGEERROR: ' + e.message));
  await page.route(/^https?:\/\/(?!test\.local)/, r => {
    const u = r.request().url();
    if (u.includes('gstatic.com/firebasejs')) {
      const body = u.includes('firebase-firestore') ? stubs.FS : u.includes('firebase-storage') ? stubs.STORAGE : u.includes('firebase-functions') ? stubs.FUNCTIONS : u.includes('firebase-auth') ? stubs.AUTH : u.includes('firebase-app') ? stubs.APP : null;
      if (body) return r.fulfill({ contentType: 'text/javascript', body });
    }
    blocked.push(u); return r.abort();
  });
  // the one viewing address: records what was asked and answers with a picture
  await page.route('https://europe-west1-sleepy-5c962.cloudfunctions.net/passportView', r => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    calls.push({ name: 'passportView', data: JSON.parse(r.request().postData() || '{}'), auth: r.request().headers().authorization });
    return r.fulfill({ status: 200, headers: cors, contentType: 'image/jpeg', body: TINY_JPG });
  });
  // the owner pages report each sign-in here
  await page.route('https://europe-west1-sleepy-5c962.cloudfunctions.net/adminSignIn', r => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    calls.push({ name: 'adminSignIn', data: JSON.parse(r.request().postData() || '{}').data, auth: r.request().headers().authorization });
    return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"result":{"ok":true}}' });
  });
  await page.route('http://test.local/**', r => {
    const p = new URL(r.request().url()).pathname;
    const f = ROOT + p;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return r.fulfill({ body: fs.readFileSync(f), contentType: MIME[require('path').extname(f)] || 'application/octet-stream' });
    return r.fulfill({ status: 404, body: '' });
  });
  await page.addInitScript(stubs.CLOCK);
  await page.addInitScript(([seed, iso]) => { window.__DB = { docs: seed, listeners: [], calls: [], uploads: [] }; window.__setClock(iso); }, [SEED(), startIso]);

  const ctxFor = docs => {
    const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/') && !k.slice(c.length + 1).includes('/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
    return {
      testClock: state.clock,
      getReservation: async id => (docs['reservations/' + id] ? { id, ...docs['reservations/' + id] } : null),
      listReservationsByCheckin: async d => col('reservations').filter(r => r.checkin === d),
      listReservationsByBookingIds: async ids => col('reservations').filter(r => ids.includes(r.bookingId)),
      listReservationsByNumberPrefix: async b => col('reservations').filter(r => r.reservationNumber >= b && r.reservationNumber <= b + '\uf8ff'),
      listGuestsByMatchedReservation: async id => col('checkin_guests').filter(g => g.matchedReservationId === id),
      listGuestsByCompanionToken: async t => col('checkin_guests').filter(g => g.companionToken === t),
      getGuest: async id => (docs['checkin_guests/' + id] ? { id, ...docs['checkin_guests/' + id] } : null),
      getApartment: async id => docs['checkin_apartments/' + id] || null,
      getHkStatus: async (room, d) => docs['hk_status/' + room + '_' + d] || null,
      listReservationsByRoom: async room => col('reservations').filter(r => r.roomCode === room),
      listStayLinks: async unit => col('stay_links').filter(l => l.unit === unit),
      readElevator: async () => ({ fs: docs['globals/elevator_code'] || null, rtdb: null }),
      addSearchFailure: async d => state.failures.push(d),
      rateLimit: async (key, max) => { state.counters[key] = (state.counters[key] || 0) + 1; return state.counters[key] > max; },
      guard: async (keys, change) => { state.guard = state.guard || {}; const out = change(keys.map(k => state.guard[k] || [])); keys.forEach((k, i) => { state.guard[k] = out.lists[i]; }); return out.value; },
      signProof: p => proof.sign(SECRET, p), verifyProof: t => proof.verify(SECRET, t),
    };
  };
  const regCtx = docs => {
    const base = ctxFor(docs);
    const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/') && !k.slice(c.length + 1).includes('/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
    return {
      getReservation: base.getReservation,
      guard: base.guard, listReservationsByNumberPrefix: base.listReservationsByNumberPrefix,
      findReservationByNumber: async n => col('reservations').find(r => r.reservationNumber === String(n) && r.status !== 'CANCELLED') || null,
      findPrimaryGuestForReservation: async (id, num) => { for (const x of [id, num].filter(Boolean)) { const g = col('checkin_guests').find(g => g.matchedReservationId === x && !g.companionGuest && (g.isPrimaryGuest || g.passportUrl)); if (g) return g; } return null; },
      getGuest: async t => docs['checkin_guests/' + t] || null,
      saveGuest: async (t, data, opts = {}) => { await page.evaluate(([p, d, m]) => window.__DBAPI.set(p, d, m), ['checkin_guests/' + t, { ...data, [opts.isCreate ? 'submittedAt' : 'updatedAt']: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 } }, !opts.isCreate]); },
      verifyProof: t => proof.verify(SECRET, t),
      runGuestUnlock: async () => ({ ok: true }), logRun: async () => {},
    };
  };
  const writer = (path, data, merge) => page.evaluate(([p, d, m]) => window.__DBAPI.set(p, d, m), [path, data, merge]);
  const dataCtx = docs => {
    const base = ctxFor(docs);
    const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/') && !k.slice(c.length + 1).includes('/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
    return {
      ...base,
      getDocData: async (c, id) => (docs[c + '/' + id] ? { ...docs[c + '/' + id] } : null),
      queryDocs: async (c, f, v, max) => col(c).filter(d => d[f] === v).slice(0, max),
      writeDoc: async (c, id, data, merge) => writer(c + '/' + id, data, merge),
      addDocData: async (c, data) => { const id = 'auto' + Math.random().toString(36).slice(2, 10); await writer(c + '/' + id, data, false); return id; },
      serverTimestamp: () => ({ __s: 'ts' }),
    };
  };
  const staffCtx = docs => {
    const base = dataCtx(docs);
    const col = c => Object.keys(docs).filter(k => k.startsWith(c + '/') && !k.slice(c.length + 1).includes('/')).map(k => ({ id: k.slice(c.length + 1), ...docs[k] }));
    const ops = { '==': (a, b) => a === b, '>=': (a, b) => a !== undefined && a >= b, '<=': (a, b) => a !== undefined && a <= b };
    return {
      ...base,
      queryWhere: async (c, filters) => col(c).filter(d => filters.every(([f, op, v]) => ops[op](d[f], v))),
      listDocs: async c => col(c),
      arrayUnion: items => ({ __s: 'union', items }),
      increment: n => ({ __s: 'inc', n }),
      pseudonym: p => '1' + String([...p].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 1e9, 7)).padStart(11, '0'),
    };
  };
  await page.exposeFunction('__callFn', async (name, data) => {
    const docs = await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.docs)));
    const meta = { ip: '9.9.9.9' };
    let out;
    try {
      if (name === 'guestFind') out = await api.runGuestFind(ctxFor(docs), data, meta);
      else if (name === 'guestStay') out = await api.runGuestStay(ctxFor(docs), data, meta);
      else if (name === 'guestData') out = await gate.runGuestData(dataCtx(docs), data, meta);
      else if (name === 'staffData') out = await staff.runStaffData(staffCtx(docs), data, meta);
      else if (name === 'passportUpload' && state.uploadReply && (out = await state.uploadReply(data)) !== undefined) {
        // the test answered for the server
      } else if (name === 'passportUpload') {
        out = await passport.runPassportUpload({
          ...dataCtx(docs), verifyProof: t => proof.verify(SECRET, t),
          today: () => state.clock.today, now: () => Date.now(), photoKey: () => PHOTO_KEY, clean: async (buf, type) => ({ data: buf, type }),
          saveFile: async (path, buf, meta) => page.evaluate(([p, size, t, sealed]) => window.__DB.uploads.push({ path: p, size, type: t, sealed }), [path, buf.length, meta.origType, meta.sealed]),
          addDocData: async () => 'log',
        }, apiOn ? data : { ...data, proof: data.proof || proof.sign(SECRET, { bases: ['007004961'] }) }, meta);
        // (?api=0 searches in the browser, so no server proof exists there; only these older screen tests use that mode)
      } else if (name === 'passportInfo') {   // only the admin page calls it; the real function checks the Google login
        out = { ok: true, photos: Object.fromEntries(data.paths.map(p => [p, { exists: true, opened: calls.filter(c => c.name === 'passportView' && c.data.path === p).length, lastMs: Date.now(), until: '2027-02-12', due: false }])) };
      }
      else if (name === 'securityDevices') out = { ok: true, devices: [
        { key: 'k1', name: 'iPhone', registered: Date.parse('2026-09-07T16:45:00Z'), refreshed: Date.parse('2026-10-12T05:00:00Z'), approved: !data.off, current: false },
        { key: 'k2', name: 'iPhone', registered: Date.parse('2026-10-17T00:39:00Z'), refreshed: 0, approved: calls.some(c => c.name === 'securityDeviceSet' && c.data.key === 'k2' && c.data.approved), current: false },
      ] };
      else if (name === 'securityDeviceSet') out = { ok: true };
      else if (name === 'adminSignIns') out = { ok: true, signIns: [
        { ms: Date.parse('2026-10-12T05:00:00Z'), page: 'admin', email: 'someone@example.com', ok: false, newDevice: false, device: 'Windows, Chrome', deviceTag: '', ip: '203.0.113.7', country: 'DE' },
        { ms: Date.parse('2026-10-12T04:00:00Z'), page: 'admin', email: 'someone@example.com', ok: true, newDevice: true, device: 'iPhone, Safari', deviceTag: 'abc123', ip: '198.51.100.4', country: '' },
      ] };
      else if (name === 'guestRegister') out = await regc.runGuestRegister(regCtx(docs), data);
      else out = { __error: { code: 'not-found', message: 'unknown function ' + name } };
    } catch (e) { out = { __error: { code: 'internal', message: e.message } }; }
    calls.push({ name, data, out });
    return out;
  });
  const setClock = async iso => { state.clock = tbilisi(iso); Object.assign(state.clock, tbilisi(iso)); await page.evaluate(i => window.__setClock(i), iso); };
  return { ctx, page, logs, calls, blocked, state, setClock };
}

const visible = (page, id) => page.evaluate(i => { const e = document.getElementById(i); return !!e && e.classList.contains('active'); }, id);
async function fillSearch(page, { name, arrival, contact = '+995555111222' }) {
  await page.evaluate(([n, a, c]) => {
    const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
    set('r-name', n); set('r-arrival', a); set('r-contact', c); set('r-checkin-time', '15:00');
  }, [name, arrival, contact]);
}
const norm = t => t.replace(/\d\d:\d\d:\d\d/g, 'hh:mm:ss').replace(/\s+/g, ' ').trim();
const SIGNED = 'Ahmed Ali';

// find the booking and accept the rules: the passport page is showing
async function toPassportPage(env, { apiOn }) {
  const { page } = env;
  await page.goto('http://test.local/checkin-guest.html?api=' + (apiOn ? 1 : 0));
  await page.waitForSelector('#search-btn', { state: 'visible', timeout: 15000 });
  await fillSearch(page, { name: 'Ahmed Ali', arrival: '2026-10-12' });
  await page.click('#search-btn');
  await page.waitForFunction(() => document.getElementById('page-rules')?.classList.contains('active'), null, { timeout: 15000 });
  for (const k of ['noise', 'smoke', 'care', 'card']) { if (await page.$('#rule-' + k)) await page.evaluate(k => { if (!document.getElementById('rule-' + k).classList.contains('checked')) window.toggleRule(k); }, k); }
  await page.fill('#rules-sign-input', SIGNED);
  await page.evaluate(() => window.onRulesSignInput && window.onRulesSignInput());
  await page.waitForFunction(() => !document.getElementById('rules-continue-btn').disabled, null, { timeout: 5000 });
  await page.click('#rules-continue-btn');
  await page.waitForFunction(() => document.getElementById('page-passport')?.classList.contains('active'), null, { timeout: 10000 });
}

async function register(env, { apiOn }) {
  const { page } = env;
  await toPassportPage(env, { apiOn });
  await page.setInputFiles('#passport-input', { name: 'passport.jpg', mimeType: 'image/jpeg', buffer: TINY_JPG });
  await page.waitForFunction(() => !document.getElementById('passport-continue-btn').disabled, null, { timeout: 10000 });
  await page.click('#passport-continue-btn');
  await page.waitForFunction(() => document.getElementById('page-home')?.classList.contains('active'), null, { timeout: 20000 });
  await page.waitForTimeout(1500);
}
module.exports = { open, register, toPassportPage, visible, fillSearch, norm, SECRET_STRINGS, SEED, TINY_JPG, tbilisi };
