'use strict';

// A passport or ID sent in the chat is not shown to the assistant, kept or passed on: the guest is asked to upload it
// on their check-in page instead. Google's text reader (the same Google project; it stores nothing) decides what a
// photo is. If it cannot be asked, the photo is withheld.

const console = require('./logSafe'); // masks phones
const VISION = 'https://vision.googleapis.com/v1/images:annotate';
const UPLOAD_PAGE = 'https://app.maxelaapartments.com/checkin-guest';
const TIMEOUT_MS = 10000;

const STRONG = ['PASSPORT', 'PASSEPORT', 'PASAPORTE', 'PASSAPORTO', 'REISEPASS', 'ПАСПОРТ', 'جواز', '护照', '護照', '여권', 'პასპორტი',
  'პირადობის', 'IDENTITY CARD', 'ID CARD', 'CARTE NATIONALE', 'NATIONAL IDENTITY', 'CARD OF IDENTITY', 'DRIVING LICEN', 'DRIVER LICEN',
  "DRIVER'S LICEN", 'RESIDENCE PERMIT', 'EMIRATES ID', 'RESIDENT IDENTITY', 'PERSONALAUSWEIS', 'ВОДИТЕЛЬСКОЕ', 'УДОСТОВЕРЕНИЕ', 'הזהות', 'דרכון', '身份证'];
const FIELDS = ['SURNAME', 'GIVEN NAME', 'NATIONALITY', 'DATE OF BIRTH', 'PLACE OF BIRTH', 'DATE OF EXPIRY', 'DATE OF ISSUE',
  'ФАМИЛИЯ', 'ДАТА РОЖДЕНИЯ', 'الجنسية', 'تاريخ الميلاد', 'გვარი', 'დაბადების თარიღი', 'DOCUMENT NO'];

/** From the words read off a picture and the number of faces on it. */
function looksLikeId({ text = '', faces = 0 } = {}) {
  const upper = String(text).toUpperCase();
  const machineLines = upper.split('\n').some((line) => {
    const s = line.replace(/\s/g, '').replace(/«/g, '<<');
    return s.length >= 20 && s.includes('<<');
  });
  // Both sides upper-cased: Georgian letters change too when upper-cased.
  const has = (w) => upper.includes(w.toUpperCase());
  const fields = FIELDS.filter(has).length;
  return machineLines || STRONG.some(has) || fields >= 2 || (faces > 0 && fields >= 1);
}

async function defaultToken() {
  const { applicationDefault } = require('firebase-admin/app');
  return (await applicationDefault().getAccessToken()).access_token;
}

/** { ok: true, identity } or { ok: false, reason }. Never throws. */
async function checkIdPhoto({ base64, fetchImpl = fetch, getToken = defaultToken, timeoutMs = TIMEOUT_MS }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(VISION, {
      method: 'POST',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ image: { content: base64 }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }, { type: 'FACE_DETECTION', maxResults: 3 }] }] }),
    });
    const body = await res.json().catch(() => null);
    const answer = body?.responses?.[0];
    if (!res.ok || !answer || answer.error) return { ok: false, reason: `text check failed (HTTP ${res.status})` };
    return { ok: true, identity: looksLikeId({ text: answer.fullTextAnnotation?.text, faces: (answer.faceAnnotations || []).length }) };
  } catch (err) {
    return { ok: false, reason: err?.name === 'AbortError' ? 'text check timed out' : `text check error: ${err?.message || err}` };
  } finally {
    clearTimeout(timer);
  }
}

// A file we never download, but whose name says what it is.
const ID_FILE = /\[document: [^\]]*(passport|pasport|паспорт|პასპორტ|(?<![a-z])id[ _-]?card)[^\]]*\]/i;
const namesIdDocument = (text) => ID_FILE.test(String(text || ''));

const ASK = {
  en: `Please don't send your passport or ID here. Upload it on your check-in page instead, where only the owner can see it: ${UPLOAD_PAGE}`,
  ka: `გთხოვთ, პასპორტი ან პირადობის მოწმობა აქ ნუ გამოაგზავნით. ატვირთეთ თქვენს check-in გვერდზე, სადაც მას მხოლოდ მფლობელი ხედავს: ${UPLOAD_PAGE}`,
  ru: `Пожалуйста, не присылайте паспорт или удостоверение сюда. Загрузите его на своей странице заезда, где его увидит только владелец: ${UPLOAD_PAGE}`,
  ar: `يُرجى عدم إرسال جواز السفر أو الهوية هنا. حمّلها على صفحة تسجيل الوصول الخاصة بك، حيث لا يراها إلا المالك: ${UPLOAD_PAGE}`,
};

// The guest's own words, without our placeholders and links.
const wordsOf = (text) => String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/https?:\/\/\S+/g, ' ').trim();

function askLine(guestText) {
  const words = wordsOf(guestText);
  if (/[Ⴀ-ჿ]/.test(words)) return ASK.ka;
  if (/[Ѐ-ӿ]/.test(words)) return ASK.ru;
  if (/[؀-ۿ]/.test(words)) return ASK.ar;
  return ASK.en;
}

/**
 * The reply plan once an ID was sent: the guest is always told where to upload it. With only the photo and no words,
 * that line is the whole reply; with a question too, it follows the answer. A leaking or angry-guest plan is left
 * as it is: those send nothing and alert the owner.
 */
function askForUpload(plan, guestText) {
  if (plan.leak || plan.angry) return plan;
  const line = askLine(guestText);
  const answer = !plan.silent && wordsOf(guestText) ? String(plan.text || '').trim() : '';
  const text = !answer ? line : answer.includes(UPLOAD_PAGE.replace('https://', '')) ? answer : `${answer}\n\n${line}`;
  return { ...plan, silent: false, text };
}

const CONTEXT_LINE = 'The guest sent a picture of a passport or ID. You cannot see it and it is not kept. Do not say you received or checked it; the system adds the request to upload it on the check-in page.';

/**
 * An ID photo is not kept where we can help it: Meta's copy is deleted and our reference to it removed.
 * removeReference(mediaId) -> how many saved messages were cleared. Never throws.
 */
async function forgetPhoto({ mediaId, accessToken, removeReference, fetchImpl = fetch, log = console }) {
  const out = { deletedAtMeta: false, cleared: 0 };
  try {
    const res = await fetchImpl(`https://graph.facebook.com/v19.0/${encodeURIComponent(mediaId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } });
    out.deletedAtMeta = res.ok;
    if (!res.ok) log.warn(`idPhoto: Meta did not delete an ID picture (HTTP ${res.status})`);
  } catch (err) {
    log.warn(`idPhoto: could not ask Meta to delete an ID picture: ${err?.message || err}`);
  }
  try {
    out.cleared = await removeReference(mediaId);
  } catch (err) {
    log.warn(`idPhoto: could not remove the saved reference to an ID picture: ${err?.message || err}`);
  }
  return out;
}

module.exports = { forgetPhoto, looksLikeId, checkIdPhoto, namesIdDocument, askForUpload, CONTEXT_LINE, UPLOAD_PAGE };
