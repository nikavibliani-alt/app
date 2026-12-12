'use strict';

// Buying time while the host has not answered an urgent alert (owner,
// 12 Dec: a guest waited outside their new room for almost 3 hours and got the
// same "They'll message you shortly" five times), and repeating the urgent push.
//
// What the guest gets in a wait is decided here, not by the model:
// - the first reply is calm and fixed, with no promise of speed
// - while the wait is open, at most one update every 20 minutes; a nudge that
//   comes sooner is kept and answered when the 20 minutes are over
// - a sentence that was already sent in this chat is never sent again
// - no reason why the page, code or booking does not work
// The model only says what kind of message the guest wrote ([URGENT:...],
// [WAIT_UPDATE:EN|KA], or an answer to a new question).
//
// State: whatsapp_urgent_waits/{phone} (server only) = { wait, repeat }.
// Pure module: the worker (index.js) reads and writes the state.

const { SEED: KB } = require('./knowledge/knowledgeBase');

const MIN = 60 * 1000;
const WAITS_COLLECTION = 'whatsapp_urgent_waits';
const UPDATE_EVERY_MS = 20 * MIN;
const REPEAT_EVERY_MS = 5 * MIN;
const REPEAT_FOR_MS = 60 * MIN;
// A wait nobody touched for this long is over: the next urgent message starts a new one.
const WAIT_MAX_MS = 3 * 60 * MIN;

const FIRST_REPLIES = {
  en: [
    "I'm sorry about this. I've let the host know and they'll get back to you as soon as they can.",
    "Sorry for the trouble. I've passed this to the host and they'll write to you here as soon as they're able to.",
    "I'm sorry you have to deal with this. The host has it marked as urgent and will write to you once they see it.",
  ],
  ka: [
    'ბოდიშს გიხდით ამის გამო. მასპინძელს შევატყობინე და მოგწერთ, როგორც კი შეძლებს.',
    'ბოდიში შეწუხებისთვის. მასპინძელს ეს უკვე გადავეცი და აქ მოგწერთ, როგორც კი მოახერხებს.',
    'ვწუხვარ, რომ ამასთან გიწევთ გამკლავება. მასპინძელს ეს სასწრაფოდ მოვნიშნე და როგორც კი ნახავს, მოგწერთ.',
  ],
};

// After "sign out and sign in with the new booking", when the guest is also stuck at the door.
const ALSO_TOLD = {
  en: "I've let the host know too, and they'll get back to you as soon as they can.",
  ka: 'მასპინძელსაც შევატყობინე და მოგწერთ, როგორც კი შეძლებს.',
};

const BAG_INTRO = {
  en: "I've reminded the host that you're waiting. You don't have to keep your bags with you in the meantime.",
  ka: 'მასპინძელს შევახსენე, რომ ელოდებით. მანამდე ბარგის თან ტარება არ მოგიწევთ.',
};

// The 20-minute updates, in order. The first one fits a guest at the door only.
const DOOR_UPDATE = {
  en: "I've reminded the host that you're still waiting. You don't have to stay by the door, they'll write to you here.",
  ka: 'მასპინძელს შევახსენე, რომ ისევ ელოდებით. კართან დგომა არ არის საჭირო, აქ მოგწერთ.',
};
const UPDATES = {
  en: [
    "The host hasn't answered yet, so I've sent them another reminder. I'm sorry this is taking so long.",
    "There's still no answer from the host. I've reminded them once more, and they'll see all your messages here.",
    "I don't have an answer from the host yet. I've just sent them a new reminder with your last message.",
  ],
  ka: [
    'მასპინძელს ჯერ არ უპასუხია, ამიტომ კიდევ ერთხელ შევახსენე. ვწუხვარ, რომ ამდენ ხანს გიწევთ ლოდინი.',
    'მასპინძლისგან პასუხი ისევ არ არის. კიდევ შევახსენე და აქ თქვენს ყველა შეტყობინებას ნახავს.',
    'მასპინძლის პასუხი ჯერ არ მაქვს. ახლა ახალი შეხსენება გავუგზავნე თქვენს ბოლო შეტყობინებასთან ერთად.',
  ],
};

// "It's because I didn't check out yet, right?", "will the elevator code work?": no reason, no guess, no yes.
const CAUSE_REPLY = {
  en: "I can't tell from here. The host will check it and write to you.",
  ka: 'აქედან ამას ვერ გეტყვით. მასპინძელი შეამოწმებს და მოგწერთ.',
};
const PASSED_ON = { en: "I've passed that on to the host too.", ka: 'ესეც მასპინძელს გადავეცი.' };

// New booking, page still signed in to the old one: always these words, in the guest's language.
const PAGE = KB.properties.shartava.checkinPageUrl;
const SIGN_OUT_REPLY = {
  en: `Please tap "Sign out" at the top of the check-in page, then sign in again with your new booking's check-in date and your name as on the new booking: ${PAGE}`,
  ka: `გთხოვთ, ჩეკ-ინის გვერდზე ზემოთ დააჭიროთ ღილაკს "Sign out" და თავიდან შეხვიდეთ ახალი ჯავშნის ჩეკ-ინის თარიღით და სახელით, როგორც ახალ ჯავშანშია: ${PAGE}`,
};

const GEORGIAN_RE = /[Ⴀ-ჿ]/;
const langOf = (text) => (GEORGIAN_RE.test(String(text || '')) ? 'ka' : 'en');

// Plainly English words: the Georgian examples in the prompt can pull the model
// into Georgian for an English message (seen in the 12 Dec replay).
const ENGLISH_RE = /\b(?:the|we|is|are|at|our|you|not|with|my|it|in|for|what|when|please|hello|waiting)\b/gi;
const plainlyEnglish = (text) => !GEORGIAN_RE.test(text) && (String(text || '').match(ENGLISH_RE) || []).length >= 2;

/** The reply language of a run: the guest's own words when they are clear, else the model's tag, else the script of its text, else of the guest's words. */
function replyLanguage(plan, guestText) {
  if (GEORGIAN_RE.test(String(guestText || '').replace(/\[[^\]]*\]/g, ' '))) return 'ka';
  if (plainlyEnglish(guestText)) return 'en';
  if (plan?.waitUpdate === 'ka' || plan?.waitUpdate === 'en') return plan.waitUpdate;
  return langOf(plan?.text || guestText);
}

/** Text -> sentences (links and "13 24 13#" stay whole). */
function sentencesOf(text) {
  return String(text || '').split(/(?<=[.!?…])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}
const norm = (s) => String(s || '').toLowerCase().replace(/[’‘`]/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ').trim();

/** Every sentence the bot already sent in this chat (assistant messages). */
function sentSentences(assistantTexts) {
  const set = new Set();
  for (const t of assistantTexts || []) for (const s of sentencesOf(String(t || '').replace(/\[VIDEO_SENT:\d+\]/g, ' '))) set.add(norm(s));
  return set;
}
const isFresh = (text, sent) => sentencesOf(text).every((s) => !sent.has(norm(s)));

// Promises of speed, and holding sentences, never sent while a guest waits for the host.
const SPEED_RE = /\b(?:shortly|(?<!as )soon|right away|right now|immediately|any (?:moment|minute)|(?:in )?(?:just )?a (?:moment|minute)|momentarily|escalat\w*|on (?:the|their|his|her) way|already on it|hang on|hold on)\b|მალე|ახლავე|გზაშია/i;
const HOLDING_RE = /\b(?:let me check|i'll check|get back to you|alert(?:ing|ed) the|let the host know|let the team|will update you|i'll let you know)\b|შევამოწმებ|გადავამოწმებ/i;
// A reason or a guess about why it does not work, or a yes to the guest's guess.
const CAUSE_RE = /^(?:yes|exactly|correct|right)[,.\s]*(?:$|it'?s\b|that\b|that'?s\b|you\b|the (?:page|code|booking)\b)|\b(?:that sounds right|you'?re right|that'?s (?:right|correct|why)|because|the reason|due to|probably|most likely|(?:looks|seems|sounds) like|might be|still (?:showing|shows|active|locked)|isn'?t active|not active|not (?:been )?unlocked|needs? to (?:be unlocked|unlock))\b|ალბათ|იმიტომ|რადგან|მიზეზი ის|როგორც ჩანს|სწორია|მართალი ხართ/i;

/**
 * The open wait, or null: an urgent alert (not an angry guest) with no Host
 * message since, touched in the last 3 hours.
 */
function openWait(state, latestOwnerMs, nowMs) {
  const w = state?.wait;
  if (!w || !Number.isFinite(w.openedAtMs)) return null;
  if (Number.isFinite(latestOwnerMs) && latestOwnerMs >= w.openedAtMs) return null;
  const last = Math.max(w.openedAtMs, Number(w.lastAlertAtMs) || 0, Number(w.lastTextAtMs) || 0);
  return nowMs - last > WAIT_MAX_MS ? null : w;
}

const KIND_TEXT = {
  LOCKOUT: 'the guest cannot get in',
  ISSUE: 'flooding or a security issue',
  WAITING: 'the guest is waiting for someone',
};

/**
 * The model's rules while an urgent alert is open, for the per-guest part of the
 * prompt ([] when none is open: then the model never hears of [WAIT_UPDATE]).
 */
function waitContextLines(wait, nowMs) {
  if (!wait) return [];
  const min = Math.max(0, Math.round((nowMs - wait.openedAtMs) / MIN));
  return [`
URGENT ALERT IS OPEN: the host was alerted ${min} minutes ago (${KIND_TEXT[wait.kind] || 'urgent'}) and has not written in this chat since; the system keeps reminding them. Until the host answers, these rules come before every rule about waiting, holding messages, worried guests, lockouts already reported and [SILENT] (only ANGRY GUEST DETECTION comes first). Choose silently by the guest's newest message and never write which rule you chose:
1. It asks for something or tells something that is not about this problem. A question this prompt answers (WiFi, parking, bags): only that answer. A request for the host (late checkout, extra nights, something broken, a refund): the reply of its own scenario with its [ESCALATE].
2. They guess or ask why the page, a code or the booking does not work, or whether it will work ("it's because I didn't check out yet, right?", "will the elevator code work?"): never explain, guess, agree or disagree. Reply: ${CAUSE_REPLY.en} (In Georgian: ${CAUSE_REPLY.ka}) If you already sent that: rule 4.
3. A different urgent problem (for example flooding), or a new booking while the page shows the old one and nobody told them to sign out and sign in yet: its own scenario.
4. Nothing new about this problem: they ask for news, what is happening, where to go, when or why nobody calls or comes, say they are still waiting or worried, write "hello" or "please", or describe or show the same problem again: reply with only [WAIT_UPDATE:EN] ([WAIT_UPDATE:KA] when you would reply in Georgian). The system sends the right message itself.
5. They say it is solved or they are in: answer as usual.
Never promise when the host will answer.
`];
}

const LUGGAGE_RE = /\b(?:bags?|luggage|suitcases?|baggage|backpacks?|packing|packed|belongings|our (?:things|stuff))\b|ბარგ|ჩემოდ|ჩანთ|багаж|чемодан|сумк|вещ/i;

/**
 * Bag storage is offered in a wait only to a Shartava guest who cannot get in
 * or is waiting, with luggage (they said so, or today is their arrival day),
 * and only once per stay.
 */
function offersBagStorage({ kind, property, arrivalDay, guestTexts, assistantTexts }) {
  const bag = KB.policies.bagStorage;
  if (kind === 'ISSUE' || String(property || '').toLowerCase() !== 'shartava') return false;
  if ((assistantTexts || []).some((t) => String(t || '').includes(bag.code) || String(t || '').includes(`[VIDEO_SENT:${bag.mediaId}]`))) return false;
  const said = (guestTexts || []).some((t) => LUGGAGE_RE.test(String(t || '')));
  return said || (kind === 'LOCKOUT' && arrivalDay === true);
}

/** The next 20-minute update that has not been sent: { text, videoId } or null when there is nothing new left to say. */
function nextUpdate({ kind, lang, sent, ctx }) {
  const bag = KB.policies.bagStorage;
  if (offersBagStorage({ ...ctx, kind })) {
    return { text: `${BAG_INTRO[lang]} ${bag.reply[lang]}`, videoId: bag.mediaId };
  }
  const pool = kind === 'LOCKOUT' ? [DOOR_UPDATE[lang], ...UPDATES[lang]] : UPDATES[lang];
  const text = pool.find((t) => isFresh(t, sent));
  return text ? { text, videoId: null } : null;
}

// The guest's last messages say they have no way into their room.
const STUCK_RE = /\b(?:can(?:'|’)?t|cannot|can not|couldn(?:'|’)?t|unable to|not able to)\s+(?:still\s+)?(?:check[ -]?in|get (?:in|inside|into)|enter|open the door)\b|\b(?:at|by|in front of) the (?:door|building|entrance)\b|\b(?:outside|downstairs|locked out)\b|ვერ შევ|ვერ შემ|ვერ ვხსნი|კართან|გარეთ|ქვემოთ ველ/i;

const NIGHT_RE = /If this is urgent please call the night contact number: \+\d+\.?/i;
// The sign-out instruction: the page's button is called "Sign out" in every language, and the reply links the page.
const SIGN_OUT_RE = /sign out/i;
const isSignOut = (text) => SIGN_OUT_RE.test(String(text || '')) && String(text).includes(PAGE.replace(/^https?:\/\//, ''));

/**
 * Applies the wait rules to a parsed reply (after the leak check).
 *   plan: parseAiReply() plan; wait: openWait() result; assistantTexts: the bot's earlier messages in this stay
 *   ctx: { property, arrivalDay, guestTexts (newest first) } for the bag storage offer and "cannot get in"
 * Returns { plan, action, dueMs?, waitText }:
 *   action 'send'   deliver the plan (waitText: it holds a wait reply, so it counts for the 20 minutes)
 *   action 'defer'  nothing to send yet: keep the guest's messages and run again at dueMs (lang: the reply language)
 * With no wait and no urgent tag the plan comes back unchanged.
 */
function applyWait(plan, { wait, nowMs, guestText, assistantTexts = [], ctx = {} }) {
  if (!plan || plan.angry) return { plan, action: 'send', waitText: false };
  const lang = replyLanguage(plan, guestText);
  const sent = sentSentences(assistantTexts);
  // Our own words for the sign-out instruction (it also survives a leaking draft).
  const signOut = isSignOut(plan.text) && isFresh(SIGN_OUT_REPLY[lang], sent) ? SIGN_OUT_REPLY[lang] : '';
  const fixed = (over) => { const { leak, ...rest } = plan; return { ...rest, silent: false, ...over }; };
  const sameProblem = wait && (!plan.urgent || plan.urgent === wait.kind || plan.urgent === 'WAITING');

  // A new urgent problem (or the first one): the calm first reply.
  if (plan.urgent && !sameProblem) {
    const first = signOut && isFresh(ALSO_TOLD[lang], sent) ? ALSO_TOLD[lang] : FIRST_REPLIES[lang].find((t) => isFresh(t, sent));
    const night = (String(plan.text || '').match(NIGHT_RE) || [''])[0];
    return { plan: fixed({ text: [signOut, [first, night].filter(Boolean).join(' ')].filter(Boolean).join('\n\n'), videoId: null, escalate: true }), action: 'send', waitText: true };
  }

  if (!wait) {
    // [WAIT_UPDATE] with no open wait should not happen: nothing to the guest, the owner is told.
    if (plan.waitUpdate) return { plan: fixed({ text: '', escalate: true }), action: 'send', waitText: false };
    if (signOut) {
      // The old booking on the page and no way into the new room: the host is alerted too, whether or not the model saw it.
      const stuck = (ctx.guestTexts || [guestText]).slice(0, 10).some((t) => STUCK_RE.test(String(t || '')));
      return stuck
        ? { plan: fixed({ text: `${signOut}\n\n${ALSO_TOLD[lang]}`, videoId: null, urgent: 'LOCKOUT', escalate: true }), action: 'send', waitText: true }
        : { plan: fixed({ text: signOut }), action: 'send', waitText: false };
    }
    // "The host will check it": exactly our words, and always with an alert, or it is not true.
    if (!plan.silent && !plan.leak && [CAUSE_REPLY.en, CAUSE_REPLY.ka].some((t) => String(plan.text || '').includes(sentencesOf(t)[1]))) {
      return { plan: { ...plan, text: CAUSE_REPLY[lang], escalate: true }, action: 'send', waitText: false };
    }
    return { plan, action: 'send', waitText: false };
  }

  const update = () => {
    const dueMs = (Number(wait.lastTextAtMs) || wait.openedAtMs) + UPDATE_EVERY_MS;
    if (nowMs < dueMs) return { plan: fixed({ text: '', videoId: null, urgent: null, escalate: false }), action: 'defer', dueMs, lang, waitText: false };
    const next = nextUpdate({ kind: wait.kind, lang, sent, ctx: { ...ctx, assistantTexts } });
    // The host is alerted again with every update, also when there is nothing new left to tell the guest.
    return { plan: fixed({ text: next ? next.text : '', videoId: next ? next.videoId : null, urgent: wait.kind, escalate: true }), action: 'send', waitText: true };
  };
  // The instruction may solve it, so it always goes out. The host already has this alert: no second one.
  if (signOut) return { plan: fixed({ text: signOut, videoId: null, urgent: null, escalate: false, waitUpdate: null }), action: 'send', waitText: false };
  if (plan.waitUpdate || plan.urgent) return update();
  if (plan.silent || plan.leak) return { plan, action: 'send', waitText: false };

  // An answer to something new: without speed promises, holding sentences,
  // reasons, or anything already said in this chat.
  const parts = sentencesOf(plan.text);
  const isCause = (s) => CAUSE_RE.test(s) && !SIGN_OUT_RE.test(s);
  const gaveCause = parts.some(isCause);
  const kept = parts.filter((s) => !SPEED_RE.test(s) && !HOLDING_RE.test(s) && !isCause(s) && !sent.has(norm(s)));
  if (kept.length === parts.length) return { plan, action: 'send', waitText: false };
  if (kept.length) return { plan: { ...plan, text: kept.join(' ') }, action: 'send', waitText: false };
  if (gaveCause && isFresh(CAUSE_REPLY[lang], sent)) return { plan: { ...plan, text: CAUSE_REPLY[lang] }, action: 'send', waitText: false };
  if (plan.escalate) return { plan: { ...plan, text: isFresh(PASSED_ON[lang], sent) ? PASSED_ON[lang] : '' }, action: 'send', waitText: false };
  return update();
}

/** The wait to store after an urgent reply went out (or its alert was sent): a new problem opens a new one. */
function nextWait(wait, kind, { nowMs, textSent }) {
  const same = wait && (wait.kind === kind || kind === 'WAITING');
  return {
    kind: same ? wait.kind : kind,
    openedAtMs: same ? wait.openedAtMs : nowMs,
    lastAlertAtMs: nowMs,
    lastTextAtMs: textSent || !same ? nowMs : Number(wait.lastTextAtMs) || wait.openedAtMs,
  };
}

// ---- Repeated urgent push ---------------------------------------------------

const REPEAT_KINDS = ['lockout', 'issue', 'waiting', 'angry'];

/** A new repeat series for one urgent alert. `payload` is the first push's payload (title, body, url, tag, ack). */
function newRepeat({ id, ackToken, payload, nowMs }) {
  return { id, ackToken, payload, startedAtMs: nowMs, count: 0, seenAtMs: null };
}

/**
 * What the repeat task number `n` (1, 2, ...) must do: { push: true, last } or
 * { push: false, reason }. Stops when the alert was opened, the owner wrote in
 * the chat, a newer alert took over, or the hour is over. A task delivered
 * twice pushes once.
 */
function repeatDecision({ repeat, id, n, latestOwnerMs, nowMs }) {
  if (!repeat || repeat.id !== id) return { push: false, reason: 'replaced by a newer alert' };
  if (repeat.seenAtMs) return { push: false, reason: 'the alert was opened' };
  if (Number.isFinite(latestOwnerMs) && latestOwnerMs >= repeat.startedAtMs) return { push: false, reason: 'the host replied' };
  if (Number(repeat.count) >= n) return { push: false, reason: 'already sent' };
  // Half a step of slack: the last one (60 min) may start a little late.
  if (nowMs - repeat.startedAtMs > REPEAT_FOR_MS + REPEAT_EVERY_MS / 2) return { push: false, reason: 'one hour is over' };
  return { push: true, last: n * REPEAT_EVERY_MS >= REPEAT_FOR_MS };
}

/** The repeat's payload: the first alert with how long it has been unanswered. */
function repeatPayload(repeat, n) {
  return { ...repeat.payload, body: `No answer for ${(n * REPEAT_EVERY_MS) / MIN} min. ${repeat.payload.body}` };
}

module.exports = {
  WAITS_COLLECTION, UPDATE_EVERY_MS, REPEAT_EVERY_MS, REPEAT_FOR_MS, WAIT_MAX_MS,
  FIRST_REPLIES, SIGN_OUT_REPLY, ALSO_TOLD, BAG_INTRO, DOOR_UPDATE, UPDATES, CAUSE_REPLY, PASSED_ON, SPEED_RE,
  REPEAT_KINDS, openWait, waitContextLines, applyWait, nextWait, offersBagStorage,
  sentencesOf, sentSentences, newRepeat, repeatDecision, repeatPayload,
};
