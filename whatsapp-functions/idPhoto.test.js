'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { forgetPhoto, looksLikeId, checkIdPhoto, namesIdDocument, askForUpload, UPLOAD_PAGE } = require('./idPhoto');

test('passports and ID cards are recognised; doors, signs and receipts are not', () => {
  assert.ok(looksLikeId({ text: 'PASSPORT\nSurname DOE' }));
  assert.ok(looksLikeId({ text: 'P<UTODOE<<JANE<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<' }));
  assert.ok(looksLikeId({ text: 'Surname\nDate of birth\n01 02 1990' }));
  assert.ok(looksLikeId({ text: 'Nationality', faces: 1 }));
  assert.ok(looksLikeId({ text: 'საქართველო პირადობის მოწმობა' }));
  for (const text of ['', 'ENTRANCE 6\nfloor 2', 'TOTAL 45 GEL\nDate 01.02.2026', 'Wi-Fi: maxela\nPassword 123', 'ID: 55 your booking']) {
    assert.equal(looksLikeId({ text }), false, text);
  }
  assert.equal(looksLikeId({ text: 'smile', faces: 2 }), false);
});

test('the text reader is asked inside the project; any failure is reported, never thrown', async () => {
  let sent = null;
  const ok = (answer, status = 200) => async (url, init) => { sent = { url, init }; return { ok: status < 300, status, json: async () => ({ responses: [answer] }) }; };
  const getToken = async () => 'token';
  let r = await checkIdPhoto({ base64: 'QUJD', getToken, fetchImpl: ok({ fullTextAnnotation: { text: 'PASSPORT' } }) });
  assert.deepEqual(r, { ok: true, identity: true });
  assert.ok(sent.url.startsWith('https://vision.googleapis.com/'));
  assert.equal(sent.init.headers.Authorization, 'Bearer token');
  r = await checkIdPhoto({ base64: 'QUJD', getToken, fetchImpl: ok({}) });
  assert.deepEqual(r, { ok: true, identity: false });
  r = await checkIdPhoto({ base64: 'QUJD', getToken, fetchImpl: ok({ error: { message: 'x' } }, 403) });
  assert.equal(r.ok, false);
  r = await checkIdPhoto({ base64: 'QUJD', getToken, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(r.ok, false);
});

test('a file named like a passport counts too', () => {
  for (const t of ['[document: passport.pdf]', '[document: My_ID_card.pdf] here', '[document: პასპორტი.pdf]']) assert.ok(namesIdDocument(t), t);
  for (const t of ['[document: booking.pdf]', '[document: paid card.pdf]', 'my passport is in the room']) assert.equal(namesIdDocument(t), false, t);
});

test('the guest is always told to upload it on the check-in page, in their language', () => {
  let p = askForUpload({ silent: true, text: '' }, '[image]');
  assert.equal(p.silent, false);
  assert.ok(p.text.includes(UPLOAD_PAGE) && p.text.startsWith("Please don't send"));
  p = askForUpload({ silent: false, text: 'Thanks, we got your passport!' }, '[image]');
  assert.ok(!p.text.includes('we got'), 'a photo with no words gets only the request');
  p = askForUpload({ silent: false, text: 'Check-in is from 14:00.' }, '[image] when is check-in?');
  assert.ok(p.text.startsWith('Check-in is from 14:00.\n\n') && p.text.includes(UPLOAD_PAGE));
  assert.ok(askForUpload({ text: '' }, '[image] გამარჯობა').text.startsWith('გთხოვთ'));
  assert.ok(askForUpload({ text: '' }, '[image] здравствуйте').text.startsWith('Пожалуйста'));
  const angry = { angry: true, text: '' };
  assert.equal(askForUpload(angry, '[image]'), angry);
});

test('an ID picture is deleted at Meta and its reference removed; a failure of one does not stop the other', async () => {
  const calls = [];
  const quiet = { warn() {} };
  const fetchImpl = async (url, init) => { calls.push([init.method, url.split('/').pop()]); return { ok: true, status: 200 }; };
  let r = await forgetPhoto({ mediaId: '123', accessToken: 't', fetchImpl, removeReference: async () => 1, log: quiet });
  assert.deepEqual([r, calls], [{ deletedAtMeta: true, cleared: 1 }, [['DELETE', '123']]]);
  r = await forgetPhoto({ mediaId: '123', accessToken: 't', fetchImpl: async () => { throw new Error('offline'); }, removeReference: async () => 2, log: quiet });
  assert.deepEqual(r, { deletedAtMeta: false, cleared: 2 });
  r = await forgetPhoto({ mediaId: '123', accessToken: 't', fetchImpl, removeReference: async () => { throw new Error('no database'); }, log: quiet });
  assert.deepEqual(r, { deletedAtMeta: true, cleared: 0 });
});
