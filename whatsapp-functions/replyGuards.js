'use strict';

// Code guards on the model's reply, after the leak check and before the urgent
// flow (owner, 13 Dec, from three real chats). Pure: the worker passes the
// chat's state in.
//
//   - The holding sentence is "I'll check and get back to you." (Georgian
//     "შევამოწმებ და მოგწერთ."), never "shortly" or "soon" in any holding
//     sentence. Never one the bot already sent in this chat for the same open
//     topic (since the host last wrote, within 3 hours), never two in one
//     reply, never next to another fixed reply or a greeting, and no "how can I
//     help" when the guest already said what they need. A reply left with
//     nothing is not sent, and there is no new alert (the topic's alert is out).
//     A NEW question in those 3 hours is never silenced by this: the holding
//     sentence stays and the owner is alerted (owner, 13 Dec). Only a nudge or
//     the same question again counts as the same open topic.
//   - The worried-guest reply ("Don't worry, our host is already on it and
//     will write to you.") is not a holding sentence: it always goes out.
//   - "thanks", "ok", "👍" after a bot or host message: no reply at all.
//   - Night (23:00 to 09:00 Tbilisi): a non-urgent holding sentence says we'll
//     get back to them during the day, never an hour.
//   - A video whose text does not say what is wrong is never left unanswered.
//   - The reply's language: English or Georgian, as the guest's newest message
//     decides (replyLanguageProblem, used with the leak check's one retry).

const { isWaitingNudge } = require('./ownerSilence');
const { asksWho } = require('./urgentWait');

const MIN = 60 * 1000;
const TBILISI_OFFSET_MS = 4 * 60 * MIN;
// Night: from 23:00 to 09:00 in Tbilisi (code only, the guest never gets an hour).
const NIGHT_FROM_HOUR = 23;
const NIGHT_UNTIL_HOUR = 9;
// "The same open topic": a holding sentence the bot sent since the host last wrote, in the last 3 hours.
const OPEN_TOPIC_MS = 3 * 60 * MIN;

// Before the handover the bot speaks as "we" (owner, 16 Dec).
const HOLDING_LINE = { en: "We'll check and get back to you.", ka: 'შევამოწმებთ და მოგწერთ.' };
const NIGHT_LINE = { en: "We'll get back to you during the day.", ka: 'დღის განმავლობაში მოგწერთ.' };
const VIDEO_ASK = {
  en: 'What did you notice? Please describe it in a message so we can help.',
  ka: 'რა შენიშნეთ? გთხოვთ, აღგვიწეროთ შეტყობინებით, რომ დაგეხმაროთ.',
};

// We serve no breakfast or food (owner, 15 Dec): every food question in the guest's message
// is answered, also next to "nothing free". A booking that says breakfast: the booking line and a normal alert.
const FOOD_LINE = { en: "We don't serve breakfast or any meals, but there are cafés and shops nearby.", ka: 'საუზმეს და კვებას არ გთავაზობთ, თუმცა ახლოს არის კაფეები და მაღაზიები.' };
const FOOD_BOOKED_LINE = { en: "We don't serve breakfast or meals. If your booking shows breakfast, it may have been listed that way by another website or a travel agency, please check with them.", ka: 'საუზმეს და კვებას არ გთავაზობთ. თუ თქვენს ჯავშანში საუზმე მითითებულია, შესაძლოა ის სხვა ვებგვერდმა ან ტურისტულმა სააგენტომ მიუთითა, გთხოვთ, მათთან გადაამოწმოთ.' };
const FOOD_RE = /\bbreakfast|\bmeals?\b|\b(?:serve|provide|offer|include[sd]?)\s+(?:any\s+)?food\b|\bfood\s+(?:is\s+)?included\b|საუზმ|კვება|завтрак/i;
const FOOD_ANSWERED_RE = /breakfast|\bmeals?\b|საუზმ|კვებ|завтрак/i;
const FOOD_BOOKED_RE = /(?:booking|reservation|ჯავშან)[^.?!]{0,40}(?:includ|breakfast|საუზმ|შედის)|\bbooked (?:with|including) breakfast/i;
// "Host" (never "hosting", მასპინძლობა) and the who-are-you answer's second sentence, the one place it stays.
const HOST_WORD_RE = /\bhosts?\b|მასპინძელ/i;
const HOST_PASS_RE = /\bpass(?:ed|ing)?\b|let .{0,30}know|(?:will|'ll) (?:write|reply|contact|get back|be in touch)|\btold\b|\binform|\bremind|გადავეცი|გადავცემ|მოგწერთ|შევატყობინ/i;
const THEY_WRITE_RE = /^(?:they|he|she)(?:'ll| will) (?:write|reply|contact|get back|be in touch)\b/i;
const WHO_TAIL = new Set(['the host will write to you here', 'მასპინძელი აქვე მოგწერთ']);
const ASSISTANT_RE = /virtual assistant|ვირტუალური ასისტენტ/i;
const THANKS_RE = /\bthank|\bkind\b|appreciat|მადლობ|გმადლობ|спасибо/i;
const WARM_THANKS = { en: "Thank you, that's very kind. Have a lovely stay.", ka: 'გმადლობთ, ძალიან სასიამოვნოა. სასიამოვნო დასვენებას გისურვებთ.' };
const HI_HELP = { en: 'Hi, how can we help?', ka: 'გამარჯობა, რით შეგვიძლია დაგეხმაროთ?' };
const KA_RE = /[Ⴀ-ჿᲐ-Ჿⴀ-⴯]/;
const LATIN_RE = /[a-z]/i;
const CYRILLIC_RE = /[Ѐ-ӿ]/;

// A sentence that only says we will check, come back or passed it on.
const HOLDING_EN = /\b(?:get back to you|let you know|keep you (?:updated|posted)|update you|(?:will|'ll) (?:message|write to|contact|reply to) you|passed (?:this|that|it) on|let the (?:host|team) know|(?:alert|alerting|alerted) the (?:host|team)|let me check|I(?:'ll| will) check|we(?:'ll| will) check|check (?:on|with|this|that|into) |look into)\b/i;
const HOLDING_KA = /შევამოწმ|გადავამოწმ|მოგწერთ|გაგაგებინებთ|შეგატყობინებთ|გადავეცი/;
const SOON_RE = /\b(?:shortly|soon|right away|immediately|right now|in a moment|asap)\b|მალე|ახლავე/i;
// The old catch-all wordings and the new one: all become HOLDING_LINE.
const GENERIC_EN_RE = /^(?:let me check(?: on that| on this| this(?: with the team)?)?|(?:I|we)(?:'ll| will) check(?: on that| this)?) and get back to you(?: shortly| soon)?\.$/i;
const GENERIC_KA_RE = /^შევამოწმებთ? და (?:მალე(?:ვე)? )?მოგწერთ(?: მალე(?:ვე)?)?\.$/;
// "shortly" / "soon" taken out of any other holding sentence.
const SOON_WORDS_EN_RE = /\s+(?:very |as )?(?:shortly|soon)(?: as possible)?(?=[\s.,!?]|$)/gi;
const SOON_WORDS_KA_RE = /\s*მალე(?:ვე)?(?=[\s.,]|$)/g;
// The night sentence replaces a holding sentence that promises to come back.
const COMES_BACK_RE = /get back to you|მოგწერთ|გაგაგებინებთ|შეგატყობინებთ/i;
// A sentence that is only a greeting, or a greeting in front of a holding sentence.
const GREETING_ONLY_RE = /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|გამარჯობა|დილა მშვიდობისა)(?: there)?[.!,]*$/i;
const GREETING_LEAD_RE = /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|გამარჯობა|დილა მშვიდობისა)(?: there)?,\s*/i;
// Fixed replies that never go out together with a holding sentence (the holding sentence is dropped).
const OTHER_FIXED = [
  "Sure, we'll bring it as soon as our cleaner is available.", 'რა თქმა უნდა, მოგიტანთ, როგორც კი დამლაგებელი გათავისუფლდება.',
  'Thank you for staying with us.', 'გმადლობთ, რომ ჩვენთან დარჩით.',
  'What did you notice?', 'რა შენიშნეთ?',
  'Hi, have a comfortable stay, and if you need anything, just message me.',
  "I'm a virtual assistant and I answer guests' messages.", 'ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ.',
  'Sorry, that night is already taken.', 'It should be free, but we need to check.', 'სავარაუდოდ, თავისუფალია, უნდა გადავამოწმოთ.', 'You can leave the amount in the apartment on your checkout day.', 'თანხა შეგიძლიათ ბინაში დატოვოთ გასვლის დღეს.', 'Good news, those nights are available.',
].map((x) => x.toLowerCase());
const isOtherFixed = (sentence) => OTHER_FIXED.includes(String(sentence).toLowerCase());
const HOW_CAN_I_HELP_RE = /^(?:(?:hi|hello|hey)(?: there)?,?\s*)?how can (?:i|we) help(?: you)?(?: with [^?]{1,60})?(?: today)?\?$|^(?:გამარჯობა,?\s*)?რით (?:შემიძლია|შეგვიძლია) დაგეხმაროთ\?$/i;
// A sorry or thank-you before the holding words is kept at night: "Sorry for the inconvenience. We'll get back to you during the day."
const POLITE_PREFIX_RE = /^((?:sorry|thank you|thanks)[^,.?]{0,60}|ბოდიში|მადლობა)\s*,\s*/i;

// The worried-guest scenario's reply: a reassurance, never treated as a holding sentence.
const WORRIED_RE = /^don['’]t worry, (?:our host is|we['’]re) already on it and will write to you\.?$/i;
const isHolding = (sentence) => !WORRIED_RE.test(String(sentence).trim()) && (HOLDING_EN.test(sentence) || HOLDING_KA.test(sentence));

// Same open topic or a new question: the guest's newest words against the words that got the holding sentence.
const STOP = new Set('the and for you your our we are is was not but with from about one get this that there what when where how can could would will have has had any some yes ok okay please thanks thank hello hi also still again want need know just now today tomorrow tonight room apartment flat here there mean really very much sorry dear please pls'.split(' '));
const contentWords = (t) => new Set(String(t || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w)));
function sameTopic(guestText, topicTexts) {
  if (isWaitingNudge(guestText)) return true;
  const now = contentWords(guestText);
  if (!now.size) return true; // "?", "hello?": a nudge
  const before = contentWords(topicTexts.join(' '));
  const shared = [...now].filter((w) => before.has(w)).length;
  return shared >= 1 && shared / now.size >= 0.3;
}

/** A holding sentence in the owner's wording: the catch-all becomes HOLDING_LINE, any other loses "shortly" / "soon". */
function plainHolding(sentence) {
  const t = String(sentence).trim();
  if (!isHolding(t)) return t;
  if (GENERIC_EN_RE.test(t)) return HOLDING_LINE.en;
  if (GENERIC_KA_RE.test(t)) return HOLDING_LINE.ka;
  return t.replace(SOON_WORDS_EN_RE, '').replace(SOON_WORDS_KA_RE, '').replace(/\s+([.,!?])/g, '$1');
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const guestWords = (text) => String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/https?:\/\/\S+/g, ' ').trim();

/** Paragraphs of sentences: [['Hi.', 'Let me check.'], ['Other paragraph.']]. */
function sentencesOf(text) {
  return String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => p.split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter(Boolean));
}
const join = (paras) => paras.map((p) => p.join(' ')).filter(Boolean).join('\n\n');

/** True between 23:00 and 09:00 in Tbilisi. */
function isNight(nowMs) {
  const h = new Date(nowMs + TBILISI_OFFSET_MS).getUTCHours();
  return h >= NIGHT_FROM_HOUR || h < NIGHT_UNTIL_HOUR;
}

/**
 * A guest batch that only says thanks, ok or a thumbs up (photos and other
 * placeholders aside). Narrower than ownerSilence's list: "sure", "yes" or "კი"
 * can answer a question, these cannot.
 */
const THANKS_OK = new Set(['ok', 'okay', 'okey', 'oki', 'okk', 'k', 'kk', 'thanks', 'thank you', 'thx', 'ty', 'tnx', 'thankyou', 'thank u', 'many thanks', 'thanks a lot', 'thanks so much',
  'thank you so much', 'thank you very much', 'ok thanks', 'ok thank you', 'okay thanks', 'okay thank you', 'okey thank you', 'ok thx', 'great thanks', 'perfect thanks', 'ok great', 'ok perfect',
  'got it', 'got it thanks', 'noted', 'merci', 'gracias', 'cheers',
  'მადლობა', 'დიდი მადლობა', 'გმადლობთ', 'მადლობთ', 'ოკ', 'კარგი', 'კარგი მადლობა', 'спасибо', 'большое спасибо', 'ок', 'окей', 'хорошо', 'хорошо спасибо']);
function onlyThanksOrOk(guestText) {
  const raw = guestWords(guestText);
  if (!raw || raw.includes('?')) return false;
  const words = raw.toLowerCase().replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, ' ').replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return /\p{Extended_Pictographic}/u.test(raw); // a thumbs up or another emoji only
  return THANKS_OK.has(words);
}

/**
 * The language the reply must be in for the guest's newest message: 'ka'
 * (Georgian letters), 'en' (Latin letters that are not Georgian written in
 * Latin, or any other script: the bot writes only English or Georgian), or
 * null when it cannot tell (no words, or Georgian written in Latin letters).
 */
const LATIN_GEORGIAN_RE = /\b(?:gamarjoba|gamarjobat|madloba|gmadlobt|rogor|xar|khar|mchirdeba|shegidzliat|shemidzlia|gtxovt|gtkhovt|ar mushaobs|ar ixsneba|ar igheba|dila mshvidobisa|naxvamdis|nakhvamdis|kargad|sadaa)\b/i;
function guestLanguage(guestText) {
  const w = guestWords(guestText);
  if (KA_RE.test(w)) return 'ka';
  if (LATIN_RE.test(w)) return LATIN_GEORGIAN_RE.test(w) ? null : 'en';
  return /\p{L}/u.test(w) ? 'en' : null;
}

/**
 * null when the reply is in the right language, else the language it must be
 * written in ('en' or 'ka'). A Georgian (or Cyrillic) reply to a guest who
 * wrote in Latin letters or another script, or a reply without Georgian letters
 * to a guest who wrote in Georgian.
 */
function replyLanguageProblem(replyText, guestText) {
  const reply = String(replyText || '').replace(/https?:\/\/\S+/g, ' ');
  if (!/\p{L}/u.test(reply)) return null;
  const want = guestLanguage(guestText);
  if (want === 'en' && (KA_RE.test(reply) || CYRILLIC_RE.test(reply))) return 'en';
  if (want === 'ka' && !KA_RE.test(reply) && LATIN_RE.test(reply)) return 'ka';
  return null;
}

/** The note for the one retry after a reply in the wrong language. */
const languageRetryNote = (lang) => `Your previous draft for this message was not sent: it was in the wrong language. Write the whole message in ${lang === 'ka' ? 'Georgian' : 'English'}, following the same rules, and nothing else.`;

/**
 * The open topic's holding sentences -> the guest's words they answered (the guest's
 * messages in the hour before, after the host last wrote). `guest` = [{ text, atMs }].
 */
function openHoldingTopics({ sent = [], guest = [], lastOwnerMs = -Infinity, nowMs }) {
  const out = new Map();
  for (const m of sent) {
    if (!(m.atMs > lastOwnerMs) || nowMs - m.atMs > OPEN_TOPIC_MS) continue;
    const asked = guest.filter((g) => g.atMs <= m.atMs && g.atMs > Math.max(lastOwnerMs, m.atMs - 60 * MIN)).map((g) => g.text);
    for (const s of sentencesOf(m.text).flat()) if (isHolding(s)) out.set(norm(plainHolding(s)), [...(out.get(norm(plainHolding(s))) || []), ...asked]);
  }
  return out;
}

/** The holding sentences the bot sent for the open topic: since the host last wrote, in the last 3 hours. */
function openHoldingSentences({ sent = [], lastOwnerMs = -Infinity, nowMs }) {
  const out = new Set();
  for (const m of sent) {
    if (!(m.atMs > lastOwnerMs) || nowMs - m.atMs > OPEN_TOPIC_MS) continue;
    for (const s of sentencesOf(m.text).flat()) if (isHolding(s)) out.add(norm(plainHolding(s)));
  }
  return out;
}

/**
 * The plan after the guards. ctx = { guestText (the newest batch), sent ([{ text, atMs }]
 * of the bot's messages), lastOwnerMs, nowMs, hasVideo }. Returns { plan, notes } (notes: what
 * changed, for the log, never guest data). A plan that ends with nothing to send
 * is silent with no escalation (silentReason says why).
 */
function guardReply(plan, ctx) {
  const notes = [];
  const lang = guestLanguage(ctx.guestText) === 'ka' ? 'ka' : 'en';
  // Urgent and door flows write their own texts (urgentWait.js), an angry guest gets nothing.
  if (plan.urgent || plan.angry || plan.step || plan.waitUpdate || plan.solved || plan.who) return { plan, notes };
  const silence = (reason) => ({ plan: { ...plan, text: '', videoId: null, silent: true, escalate: false, silentReason: reason }, notes: [...notes, reason] });
  // "thanks", "ok", a thumbs up after a bot or host message: no reply at all.
  if (ctx.afterReply && onlyThanksOrOk(ctx.guestText)) return plan.silent ? { plan, notes } : silence('thanks_after_reply');
  if (plan.silent) {
    if (ctx.hasVideo && !onlyThanksOrOk(ctx.guestText)) {
      notes.push('a video was left unanswered: asked what they noticed');
      return { plan: { ...plan, silent: false, text: VIDEO_ASK[lang], escalate: true }, notes };
    }
    return { plan, notes };
  }
  if (!plan.text) return { plan, notes };

  let paras = sentencesOf(plan.text);
  const all = () => paras.flat();
  let escalateOff = false;
  // "Virtual assistant" only when the guest asks who they are talking to (owner, 16 Dec); a thank-you gets a warm answer.
  const askedWho = asksWho(ctx.guestText);
  if (!askedWho && all().some((s) => ASSISTANT_RE.test(s))) {
    paras = paras.map((p) => p.filter((s) => !ASSISTANT_RE.test(s) && !WHO_TAIL.has(norm(s))));
    notes.push('virtual assistant removed (not asked)');
    if (!all().length) {
      paras = [[(THANKS_RE.test(guestWords(ctx.guestText)) ? WARM_THANKS : HI_HELP)[lang]]];
      escalateOff = true;
    }
  }
  // No "host" before the handover (owner, 16 Dec): a sentence about the host is not sent; passing on becomes the holding sentence.
  let hostRemoved = false;
  paras = paras.map((p) => {
    const out = [];
    let afterHost = false;
    for (const s of p) {
      if (HOST_WORD_RE.test(s) && !(askedWho && WHO_TAIL.has(norm(s)))) {
        hostRemoved = true;
        if (isHolding(s) || HOST_PASS_RE.test(s)) out.push(HOLDING_LINE[KA_RE.test(s) ? 'ka' : 'en']);
        afterHost = true;
        continue;
      }
      if (afterHost && THEY_WRITE_RE.test(s)) continue;
      afterHost = false;
      out.push(s);
    }
    return out;
  });
  if (hostRemoved) {
    notes.push('host mention removed');
    if (!all().length) paras = [[HOLDING_LINE[lang]]];
  }
  // The owner's wording for every holding sentence.
  const plain = paras.map((p) => p.map((x) => plainHolding(isHolding(x) && GREETING_LEAD_RE.test(x) ? x.replace(GREETING_LEAD_RE, '').replace(/^\p{Ll}/u, (c) => c.toUpperCase()) : x)));
  if (plain.flat().join(' ') !== all().join(' ')) { paras = plain; notes.push('holding sentence in the owner\'s wording'); }
  // A greeting alone next to anything else is dropped (no greeting + holding sentence).
  if (all().length > 1 && all().some((x) => GREETING_ONLY_RE.test(x))) {
    paras = paras.map((p) => p.filter((x) => !GREETING_ONLY_RE.test(x)));
    notes.push('dropped a greeting');
  }
  // "Hi, how can I help you with the broom?" when the guest already said what they need.
  if (all().length > 1 && all().some((s) => HOW_CAN_I_HELP_RE.test(s))) {
    paras = paras.map((p) => p.filter((s) => !HOW_CAN_I_HELP_RE.test(s)));
    notes.push('dropped "how can I help"');
  }
  // Never two holding sentences in one reply: the first one stays.
  let seen = false;
  paras = paras.map((p) => p.filter((s) => { if (!isHolding(s)) return true; if (seen) { notes.push('dropped a second holding sentence'); return false; } seen = true; return true; }));
  // Never a holding sentence next to another fixed reply: the other one says it.
  if (all().some(isOtherFixed) && all().some((x) => isHolding(x) && !isOtherFixed(x))) {
    paras = paras.map((p) => p.filter((x) => !isHolding(x) || isOtherFixed(x)));
    notes.push('dropped a holding sentence next to another fixed reply');
  }
  const holdingOnly = all().length > 0 && all().every(isHolding);
  if (holdingOnly && !plan.videoId && onlyThanksOrOk(ctx.guestText)) return silence('holding_after_thanks');
  // A holding sentence the bot already sent for this open topic is not sent again.
  // A new question is not that topic: it keeps the sentence and the owner gets an alert.
  let alert = false;
  const open = openHoldingTopics(ctx);
  const repeated = all().filter((s) => isHolding(s) && open.has(norm(s)));
  if (repeated.length) {
    const asked = repeated.flatMap((s) => open.get(norm(s)));
    if (ctx.guest && sameTopic(ctx.guestText, asked)) {
      paras = paras.map((p) => p.filter((s) => !(isHolding(s) && open.has(norm(s)))));
      notes.push('dropped a repeated holding sentence (same open topic)');
      if (!all().length && !plan.videoId) return silence('holding_repeat');
    } else {
      alert = true;
      notes.push('a new question: the holding sentence stays, with an alert');
    }
  }
  // Night: "during the day" instead of "shortly".
  if (isNight(ctx.nowMs)) {
    let changed = false;
    paras = paras.map((p) => p.map((s) => {
      if (!isHolding(s) || !(SOON_RE.test(s) || COMES_BACK_RE.test(s))) return s;
      changed = true;
      const line = NIGHT_LINE[KA_RE.test(s) ? 'ka' : 'en'];
      const polite = s.match(POLITE_PREFIX_RE);
      return polite ? `${polite[1]}. ${line}` : line;
    }));
    if (changed) {
      // Never the night sentence twice.
      let once = false;
      paras = paras.map((p) => p.filter((s) => { const has = s.endsWith(NIGHT_LINE.en) || s.endsWith(NIGHT_LINE.ka); if (!has) return true; if (once) return false; once = true; return true; }));
      notes.push('night: "during the day"');
    }
  }
  // A food question the reply left out: the fixed line after the rest.
  const guestOnly = guestWords(ctx.guestText);
  if (FOOD_RE.test(guestOnly) && all().length && !FOOD_ANSWERED_RE.test(all().join(' '))) {
    const booked = FOOD_BOOKED_RE.test(guestOnly);
    const line = (booked ? FOOD_BOOKED_LINE : FOOD_LINE)[KA_RE.test(all().join(' ')) ? 'ka' : lang];
    paras = [...paras, [line]];
    if (booked) alert = true;
    notes.push(booked ? 'food question answered (booking says breakfast, alert)' : 'food question answered');
  }
  const text = join(paras);
  const changed = text === plan.text ? plan : { ...plan, text };
  const next = escalateOff ? { ...changed, escalate: false } : changed;
  return { plan: alert && !next.escalate ? { ...next, escalate: true } : next, notes };
}

module.exports = {
  WARM_THANKS, HI_HELP, FOOD_LINE, FOOD_BOOKED_LINE, HOLDING_LINE, plainHolding, NIGHT_LINE, VIDEO_ASK, OPEN_TOPIC_MS, isNight, isHolding, sentencesOf, onlyThanksOrOk, guestLanguage, replyLanguageProblem, languageRetryNote, openHoldingSentences, openHoldingTopics, sameTopic, guardReply,
};
