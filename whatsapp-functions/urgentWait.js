'use strict';

// A guest who cannot get in, and other urgent problems (owner, 12 and 13 Dec:
// a guest waited outside their new room for almost 3 hours and kept getting
// "The host will message you shortly" from the host's own number).
//
// 1. Steps: the bot first tries to solve it itself, as "we", without a word
//    about the host: up to 2 different steps. The host is alerted in the
//    background from the first message on.
// 2. Handover: when the steps did not help, or none fits, the bot says once
//    that it is the AI assistant and that the host will write.
// 3. Updates: after that at most 3, one per 20 minutes at most. A nudge that
//    comes sooner is kept and answered when the 20 minutes are over.
// A sentence is never sent twice, and the bot never says why something does not
// work. All these texts are fixed here; the model only says, with tags, what
// kind of message the guest wrote and which step fits ([STEP:...], [SOLVED],
// [WHO], [WAIT_UPDATE], [KA] = reply in Georgian).
//
// State: whatsapp_urgent_waits/{phone} (server only) = { wait, repeat }.
// Pure module: the worker (index.js) reads and writes the state.

const { SEED: KB } = require('./knowledge/knowledgeBase');

const MIN = 60 * 1000;
const WAITS_COLLECTION = 'whatsapp_urgent_waits';
const MAX_STEPS = 2;
const MAX_UPDATES = 3;
const UPDATE_EVERY_MS = 20 * MIN;
const REPEAT_EVERY_MS = 5 * MIN;
const REPEAT_FOR_MS = 60 * MIN;
// A wait nobody touched for this long is over: the next urgent message starts a new one.
const WAIT_MAX_MS = 3 * 60 * MIN;
// "Never the same sentence twice" looks back this far: a new lockout days later starts fresh.
const SAID_WINDOW_MS = 12 * 60 * MIN;

const PAGE = KB.properties.shartava.checkinPageUrl;

// Before the first step of a guest who cannot get in.
const STEP_INTRO = { en: "Sorry about this, let's sort it out.", ka: 'ბოდიში შეფერხებისთვის, მოდით, მოვაგვაროთ.' };
const STEPS = {
  SIGNIN: {
    en: `Please tap "Sign out" at the top of the check-in page, then sign in again with your new booking's check-in date and your name as on that booking: ${PAGE}`,
    ka: `გთხოვთ, ჩეკ-ინის გვერდზე ზემოთ დააჭიროთ "Sign out"-ს და ხელახლა შეხვიდეთ ახალი ჯავშნის თარიღითა და სახელით: ${PAGE}`,
  },
  NAME: {
    en: `Please try signing in once more with your full name as on the booking and your check-in date: ${PAGE}`,
    ka: `გთხოვთ, კიდევ ერთხელ სცადოთ შესვლა ჯავშანზე მითითებული სრული სახელითა და ჩეკ-ინის თარიღით: ${PAGE}`,
  },
  REFRESH: {
    en: `Please refresh the check-in page and see if your code shows now: ${PAGE}`,
    ka: `გთხოვთ, განაახლოთ ჩეკ-ინის გვერდი და ნახოთ, გამოჩნდა თუ არა კოდი: ${PAGE}`,
  },
  ARRIVAL: {
    en: 'Please scroll down on your check-in page to the arrival steps with the photos and codes. If you don\'t see them, tap "Show arrival instructions".',
    ka: 'გთხოვთ, ჩეკ-ინის გვერდზე ქვემოთ ჩამოსქროლოთ, იქ არის შესვლის ნაბიჯები ფოტოებითა და კოდებით. თუ არ ჩანს, დააჭირეთ ღილაკს "ჩასვლის ინსტრუქციის ჩვენება".',
  },
  FORM: {
    en: `Please fill in the check-in form first, your entrance and access instructions will be right there: ${PAGE}`,
    ka: `გთხოვთ, ჯერ შეავსოთ ჩეკ-ინის ფორმა, შესვლის ინსტრუქცია იქვე გამოჩნდება: ${PAGE}`,
  },
  CODE: {
    en: 'Please type the door code from your check-in page on the keypad, then press #.',
    ka: 'გთხოვთ, აკრიფოთ კარის კოდი ჩეკ-ინის გვერდიდან და ბოლოს დააჭიროთ #-ს.',
  },
};

// Too early, and nobody said the room is ready: not a lockout (owner, 13 Dec).
const EARLY_REPLY = {
  en: `Your door code will appear on your check-in page from 3pm, sometimes a bit earlier if your apartment gets cleaned ahead of schedule: ${PAGE}`,
  ka: KB.policies.checkin.doorCodeTimingKa,
};

const HANDOVER = {
  en: "I'm Maxela's AI assistant. I couldn't solve this from here, so I've passed it to the host, who will write to you here as soon as possible.",
  ka: 'მე Maxela-ს AI ასისტენტი ვარ. აქედან ამის მოგვარება ვერ შევძელი, ამიტომ მასპინძელს გადავეცი და აქ მოგწერთ, როგორც კი შეძლებს.',
};
const WHO_REPLY = {
  en: "This is Maxela's AI assistant, I help answer messages. The host will write to you here.",
  ka: 'მე Maxela-ს AI ასისტენტი ვარ, სტუმრების შეტყობინებებს ვპასუხობ. მასპინძელი აქ მოგწერთ.',
};
const UPDATES = {
  en: [
    "The host hasn't answered yet, I've reminded them again.",
    "Still no answer from the host, sorry for the long wait. I've sent another reminder.",
    "I'm still trying to reach the host. They'll see all your messages here.",
  ],
  ka: [
    'მასპინძელს ჯერ არ უპასუხია, კიდევ ერთხელ შევახსენე.',
    'მასპინძლისგან პასუხი ისევ არ არის, ბოდიში ხანგრძლივი ლოდინისთვის. ახალი შეხსენება გავუგზავნე.',
    'ისევ ვცდილობ მასპინძელთან დაკავშირებას. აქ თქვენს ყველა შეტყობინებას ნახავს.',
  ],
};
// Texts the bot already had (prompt), reused word for word.
const PASSED_ON = { en: "I've passed that on to the host too.", ka: 'ესეც მასპინძელს გადავეცი.' };
const SOLVED_REPLY = { en: 'Have a comfortable stay, and if you need anything, just message me.', ka: 'კომფორტულად დასვენებას გისურვებთ, თუ რაიმე დაგჭირდებათ, მომწერეთ.' };

const GEORGIAN_RE = /[Ⴀ-ჿ]/;
const withoutMarks = (t) => String(t || '').replace(/\[[^\]]*\]/g, ' ').replace(/https?:\/\/\S+/g, ' ');

// Plainly English words: the Georgian examples in the prompt can pull the model
// into Georgian for an English message (seen in the 12 Dec replay).
const ENGLISH_RE = /\b(?:the|we|is|are|at|our|you|not|with|my|it|in|for|what|when|please|hello|waiting)\b/gi;
const plainlyEnglish = (text) => !GEORGIAN_RE.test(text) && (String(text || '').match(ENGLISH_RE) || []).length >= 2;

/**
 * The reply language of a run: the guest's own newest words when they are
 * clear, else what the model says ([KA], or Georgian text), else the guest's
 * last words before (a photo or "?" has no language of its own).
 */
function replyLanguage(plan, guestText, guestTexts = []) {
  const newest = withoutMarks(guestText);
  if (GEORGIAN_RE.test(newest)) return 'ka';
  if (plainlyEnglish(newest)) return 'en';
  if (plan?.georgian || GEORGIAN_RE.test(withoutMarks(plan?.text))) return 'ka';
  if (/\p{L}/u.test(newest)) return 'en';
  return GEORGIAN_RE.test(withoutMarks(guestTexts.find((t) => /\p{L}/u.test(withoutMarks(t))))) ? 'ka' : 'en';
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

// Promises of speed, and holding sentences, never sent while a guest waits for the host.
const SPEED_RE = /\b(?:shortly|(?<!as )soon|right away|right now|immediately|any (?:moment|minute)|(?:in )?(?:just )?a (?:moment|minute)|momentarily|escalat\w*|on (?:the|their|his|her) way|already on it|hang on|hold on)\b|მალე|ახლავე|გზაშია/i;
const HOLDING_RE = /\b(?:let me check|i'll check|get back to you|alert(?:ing|ed) the|let the host know|let the team|will update you|i'll let you know)\b|შევამოწმებ|გადავამოწმებ/i;
// A reason or a guess about why it does not work, or a yes to the guest's guess.
const CAUSE_RE = /^(?:yes|exactly|correct|right)[,.\s]*(?:$|it'?s\b|that\b|that'?s\b|you\b|the (?:page|code|booking)\b)|\b(?:that sounds right|you'?re right|that'?s (?:right|correct|why)|because|the reason|due to|probably|most likely|(?:looks|seems|sounds) like|might be|still (?:showing|shows|active|locked)|isn'?t active|not active|not (?:been )?unlocked|needs? to (?:be unlocked|unlock))\b|ალბათ|იმიტომ|რადგან|მიზეზი ის|როგორც ჩანს|სწორია|მართალი ხართ/i;

// Before the handover the guest hears nothing about a host, a team or an alert.
const HOST_RE = /\b(?:hosts?|owner|(?:the|our) team|alert(?:ed|ing)?)\b|მასპინძ|მფლობელ|გუნდ/i;
// "Are you the host?", "who are you?", "are you a bot?"
const WHO_RE = /\b(?:are|r|is|am)\s+(?:you|u|this|it|i)\s+(?:not\s+)?(?:really\s+)?(?:talking to\s+|speaking to\s+|chatting with\s+)?(?:an?\s+|the\s+)?(?:real\s+)?(?:host|owner|bot|chatbot|robot|ai|human|person|machine|automat\w*)\b|\bwho\s+(?:are|r|is)\s+(?:you|u|this)\b|\byou(?:'re|r| are)?\s+(?:not\s+)?(?:an?\s+|the\s+)?(?:bot|robot|host)\s*\?|ვინ ხართ|ვინ ხარ(?![ა-ჰ])|ვინ არის ეს|(?:მასპინძელი|ბოტი|რობოტი|ადამიანი) ხართ|(?:ბოტია|რობოტია)|кто (?:вы|это)|вы (?:хозяин|бот|робот)|это бот/i;
const asksAssistant = (text) => /\bassistant\b|ასისტენტ/i.test(String(text || ''));
const asksWho = (text) => WHO_RE.test(withoutMarks(text));
const onlyAsksWho = (text) => asksWho(text) && withoutMarks(text).replace(WHO_RE, ' ').replace(/[^\p{L}]+/gu, ' ').trim().length <= 12;

// "Ok please", "yes please", "I will try", "one moment": not a word about whether it worked. ("Please" alone is a nudge.)
const AGREE_RE = /^(?:(?:ok|okay|okey|pk|k|yes|yeah|yep|sure|fine|alright|all right|thanks|thank you|please|pls|got it|(?:i|we)(?: will|'ll) (?:try|do|check)(?: it| that| now)*|will (?:try|do)|trying(?: now)?|one (?:moment|second|sec|minute)|კარგი|კი|დიახ|გასაგებია|მადლობა|ვცდი|ვცდით|ვნახავ|გთხოვთ)[\s,.]*)+$/i;
const isAgreeing = (text) => {
  const t = withoutMarks(text).replace(/’/g, "'").trim();
  return AGREE_RE.test(t) && !/^(?:(?:please|pls|გთხოვთ)[\s,.]*)+$/i.test(t);
};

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

const STEP_WHEN = {
  SIGNIN: 'they have a new booking (or new dates) and the page shows the old or an ended booking',
  NAME: 'the page does not find or cannot verify their booking',
  REFRESH: 'the page shows a countdown or no code, or a QR or elevator code they tried is not accepted',
  CODE: 'they can see the door code and the lock does not open or react (never when the code does not show)',
  ARRIVAL: 'they do not know where to go, which door or where the codes are, or ask whether a code will work',
  NONE: 'none of these fits',
};
/** The step tags with when each fits, for the prompt; `given` (ids) are left out. */
const stepList = (given = []) => Object.entries(STEP_WHEN).filter(([id]) => !given.includes(id)).map(([id, when]) => `[STEP:${id}] ${when}`).join('; ');

/**
 * The model's rules while an urgent problem is open, for the per-guest part of
 * the prompt ([] when none is open).
 */
function waitContextLines(wait, nowMs) {
  if (!wait) return [];
  const min = Math.max(0, Math.round((nowMs - wait.openedAtMs) / MIN));
  const problem = KIND_TEXT[wait.kind] || 'urgent';
  const first = 'These rules come before every rule about waiting, holding messages, worried guests, lockouts already reported and [SILENT] (only ANGRY GUEST DETECTION comes first). Choose silently by the guest\'s newest message and never write which rule you chose. Where a rule says only a tag, write no text at all: the system writes the message. Add [KA] next to the tag when your reply would be in Georgian.';
  const common = `1. They say it is solved (it opened, it works now, they are in): only [SOLVED].
2. They ask who you are, whether you are the host, or whether you are a bot: [WHO], together with the tag of the last rule when the message also says the problem is still there.
3. Something that is not about this problem: a question this prompt answers (WiFi, parking, bags): only that answer. A request (late checkout, extra nights, something broken, a refund): the reply of its own scenario with its [ESCALATE]. A different urgent problem (for example flooding): its own scenario.`;
  if (!wait.handedAtMs) {
    const given = wait.steps || [];
    return [`
URGENT PROBLEM BEING SOLVED: ${problem}, since ${min} minutes. ${first} The guest has not been told about any alert: never mention the host, the owner, the team or an alert.
${common}
4. They only agree or say they will try ("ok", "yes please", "one moment"): only [SILENT].
5. Everything else, because it is not solved yet: it still does not work, "hello?", what is happening, where to go, another photo of the same problem, or a guess or question about why it does not work or whether it will (never explain, agree or disagree): only the tag of the next step that fits. Steps already given: ${given.join(', ') || 'none'}. ${stepList(given)}.
`];
  }
  return [`
URGENT ALERT IS OPEN: ${problem}, since ${min} minutes. The guest was told that the host will write to them here, and the host has not yet; the system keeps reminding the host. ${first}
${common}
4. Everything else: they ask for news, what is happening, where to go, when or why nobody calls or comes, say they are still waiting or worried, write "hello" or "please", show the same problem again, or guess why it does not work (never explain, agree or disagree): only [WAIT_UPDATE].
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

// The guest's last messages say they have no way into their room.
const STUCK_RE = /\b(?:can(?:'|’)?t|cannot|can not|couldn(?:'|’)?t|unable to|not able to)\s+(?:still\s+)?(?:check[ -]?in|get (?:in|inside|into)|enter|open the door)\b|\b(?:at|by|in front of) the (?:door|building|entrance)\b|\b(?:outside|downstairs|locked out)\b|ვერ შევ|ვერ შემ|ვერ ვხსნი|კართან|გარეთ|ქვემოთ ველ/i;

// The guest has no code to type.
const NO_CODE_RE = /\b(?:no|without|not (?:see|get|have|find)(?:ing)?) (?:a |the |any |my )?(?:door )?code\b|\b(?:not|n't|never) (?:\w+ )?(?:show|appear|visible|there)|countdown|არ ჩანს|არ გამოჩნ|ვერ ვხედავ|კოდი არ (?:არის|მაქვს)/i;

const NEW_BOOKING_RE = /\b(?:new|another|second) (?:booking|reservation|dates)\b|(?:ახალი|სხვა|მეორე) (?:ჯავშ|რეზერვ|თარიღ)/i;

// The host told the guest that the room is ready or that they can come in or move.
const HOST_READY_RE = /\bready\b|\byou can (?:come|move|enter|go (?:in|up)|check[ -]?in|get in)\b|\bunlock|\bcome in\b|მზად არის|მზადაა|შეგიძლიათ (?:შეხვიდეთ|მობრძანდეთ|გადახვიდეთ)|გავხსნი|გახსნილია/i;
const hostSaidReady = (hostTexts) => (hostTexts || []).some((t) => HOST_READY_RE.test(String(t || '')));

const NIGHT_RE = /If this is urgent please call the night contact number: \+\d+\.?/i;

/**
 * Applies the urgent rules to a parsed reply (after the leak check).
 *   plan: parseAiReply() plan; wait: openWait() result
 *   assistantTexts: the bot's messages of the last 12 hours (SAID_WINDOW_MS)
 *   ctx: { property, arrivalDay, checkinOpen ('yes'|'no'|'unknown'), formFilled, hostTexts (last 24 hours),
 *     guestTexts (newest first), stayTexts (all bot messages of the stay) }
 * Returns { plan, action, wait?, solved?, dueMs?, lang }:
 *   action 'send'   deliver the plan; then store `wait` when it is set (solved: the wait and the repeats end)
 *   action 'defer'  nothing to send yet: keep the guest's messages and run again at dueMs
 * A plan with `pushOnly` alerts the host by push, without WhatsApp. With no
 * wait and no urgent message the plan comes back unchanged.
 */
function applyWait(parsed, { wait, nowMs, guestText, assistantTexts = [], ctx = {} }) {
  const guestTexts = ctx.guestTexts || [guestText];
  let plan = parsed;
  const lang = replyLanguage(plan, guestText, guestTexts);
  if (!plan || plan.angry) return { plan, action: 'send', lang };
  const said = assistantTexts.map(norm).join(' | ');
  const isNew = (t) => !said.includes(norm(t));
  // The two-sentence lines, each with its own "already said" sentence.
  const [whoAmI] = sentencesOf(WHO_REPLY[lang]);
  const [, passedOver] = sentencesOf(HANDOVER[lang]);
  const sent = sentSentences(assistantTexts);
  const alerting = { urgent: null, pushOnly: false, escalate: false };
  const fixed = (over) => { const { leak, ...rest } = plan; return { ...rest, silent: false, videoId: null, ...alerting, ...over }; };
  const night = (String(plan.text || '').match(NIGHT_RE) || [''])[0];
  const who = (plan.who || asksWho(guestText)) && isNew(whoAmI) ? WHO_REPLY[lang] : '';
  const join = (...parts) => parts.filter(Boolean).join('\n\n');

  /** The next thing to say about the problem: an unused step, the handover, or null when both are used up. */
  const nextMove = (w) => {
    const given = w.steps || [];
    if (w.kind === 'LOCKOUT' && given.length < MAX_STEPS && plan.step !== 'NONE') {
      // The model's choice; a missing one is a refresh. One that was given before does not fit again.
      const id = plan.step || 'REFRESH';
      const fits = id !== 'CODE' || !NO_CODE_RE.test(withoutMarks(guestText));
      if (STEPS[id] && fits && !given.includes(id) && isNew(STEPS[id][lang])) return { text: join(who, given.length || !isNew(STEP_INTRO[lang]) ? STEPS[id][lang] : `${STEP_INTRO[lang]} ${STEPS[id][lang]}`), wait: { ...w, steps: [...given, id] } };
    }
    // "I'm Maxela's AI assistant" only once: asked just now, or said before.
    if (isNew(passedOver)) return { text: who ? `${whoAmI} ${passedOver}` : isNew(whoAmI) ? HANDOVER[lang] : passedOver, wait: { ...w, handedAtMs: nowMs }, handed: true };
    return null;
  };
  /** The next update that was not sent, with the bag storage (and its photos) on the first one for a guest with luggage. */
  const nextUpdate = (w) => {
    const text = (Number(w.updates) || 0) < MAX_UPDATES ? UPDATES[lang].find(isNew) : null;
    if (!text) return { text: '', videoId: null };
    const bag = KB.policies.bagStorage;
    return offersBagStorage({ ...ctx, kind: w.kind, guestTexts, assistantTexts: ctx.stayTexts || assistantTexts })
      ? { text: join(text, bag.reply[lang]), videoId: bag.mediaId } : { text, videoId: null };
  };

  // Not urgent so far, and nothing in this message opens a problem?
  const stuck = guestTexts.slice(0, 10).some((t) => STUCK_RE.test(String(t || '')));
  // "I have a new booking" with a screenshot, and only "let me check" for it: that is the sign-in step.
  if (!wait && !plan.step && !plan.urgent && !plan.silent && HOLDING_RE.test(plan.text) && /\[image\]/.test(guestText) && NEW_BOOKING_RE.test(guestText)) {
    plan = { ...plan, step: 'SIGNIN', text: '', escalate: false };
  }
  if (!wait && (plan.urgent === 'LOCKOUT' || plan.step)) {
    // Early for a room that is not ready: no alert, the time it opens.
    if (ctx.checkinOpen === 'no' && plan.step !== 'SIGNIN' && !hostSaidReady(ctx.hostTexts)) {
      return { plan: fixed({ text: join(who, ctx.formFilled === false ? STEPS.FORM[lang] : EARLY_REPLY[lang]), escalate: !!who }), action: 'send', lang };
    }
    // "How do we get in?" without the form: the page has no steps for them yet.
    if (plan.step === 'ARRIVAL' && ctx.formFilled === false) plan = { ...plan, step: 'FORM', urgent: null };
    // A new booking alone is not an emergency; not being able to get in is, and so is signing in again without success.
    if (plan.step === 'SIGNIN') plan = { ...plan, urgent: stuck || !isNew(STEPS.SIGNIN[lang]) ? 'LOCKOUT' : null };
  }
  const kind = plan.urgent || (!wait && plan.step && plan.step !== 'FORM' && stuck ? 'LOCKOUT' : null);
  const sameProblem = wait && (!kind || kind === wait.kind || kind === 'WAITING');

  if (kind && !sameProblem) {
    // A new urgent problem: the host is alerted at once (WhatsApp and push), the guest gets the first step.
    const opened = { kind, openedAtMs: nowMs, lastAlertAtMs: nowMs, lastTextAtMs: nowMs, steps: [], handedAtMs: null, updates: 0 };
    const move = nextMove(opened);
    const again = move ? null : nextUpdate(opened); // told about the host before in this chat: go on from there
    return {
      plan: fixed({ text: join(move ? move.text : join(who, again.text), night), videoId: again ? again.videoId : null, urgent: kind, escalate: true }),
      action: 'send',
      wait: move ? move.wait : { ...opened, handedAtMs: nowMs, updates: again.text ? 1 : 0 },
      lang,
    };
  }

  if (!wait) {
    if (plan.step && STEPS[plan.step] && isNew(STEPS[plan.step][lang])) {
      return { plan: fixed({ text: join(who, STEPS[plan.step][lang]), escalate: !!who }), action: 'send', lang };
    }
    // "The host will write to you here" is only true when the host is told.
    if (who) {
      const rest = plan.silent || plan.leak ? '' : sentencesOf(plan.text).filter((x) => !sentencesOf(WHO_REPLY[lang]).map(norm).includes(norm(x))).join(' ');
      return { plan: fixed({ text: join(who, HOLDING_RE.test(rest) || asksAssistant(rest) ? '' : rest), videoId: plan.videoId, escalate: true }), action: 'send', lang };
    }
    // Tags that only mean something in an open wait, or a step already given: the owner gets it.
    if (!plan.text && !plan.videoId && (plan.waitUpdate || plan.solved || plan.step || plan.who)) return { plan: fixed({ escalate: !plan.solved, silent: !!plan.solved }), action: 'send', lang };
    return { plan, action: 'send', lang };
  }

  if (plan.solved) return { plan: fixed({ text: isNew(SOLVED_REPLY[lang]) ? SOLVED_REPLY[lang] : '', silent: !isNew(SOLVED_REPLY[lang]) }), action: 'send', wait: null, solved: true, lang };

  // "Ok please", "I will try": they are on it, nothing to add.
  if (isAgreeing(guestText)) return { plan: fixed({ text: '', silent: true }), action: 'send', lang };

  const goOn = () => {
    if (!wait.handedAtMs) {
      const move = nextMove(wait);
      // Steps used up: the handover (or the next update when this chat had one), and the host's phone rings again.
      const up = move ? null : nextUpdate(wait);
      const handed = !move || move.handed;
      const w = move ? move.wait : { ...wait, handedAtMs: nowMs, updates: up.text ? 1 : 0 };
      return {
        plan: fixed({ text: move ? move.text : join(who, up.text), videoId: up ? up.videoId : null, ...(handed ? { urgent: wait.kind, pushOnly: true, escalate: true } : {}) }),
        action: 'send',
        wait: { ...w, lastTextAtMs: nowMs, ...(handed ? { lastAlertAtMs: nowMs } : {}) },
        lang,
      };
    }
    if (who) return { plan: fixed({ text: who }), action: 'send', lang };
    const dueMs = (Number(wait.lastTextAtMs) || wait.handedAtMs) + UPDATE_EVERY_MS;
    if (nowMs < dueMs) return { plan: fixed({ text: '' }), action: 'defer', dueMs, lang };
    const up = nextUpdate(wait);
    // The host's phone rings with every update, also when there is nothing new left to tell the guest.
    return { plan: fixed({ ...up, urgent: wait.kind, pushOnly: true, escalate: true }), action: 'send', wait: { ...wait, lastTextAtMs: nowMs, lastAlertAtMs: nowMs, updates: (Number(wait.updates) || 0) + 1 }, lang };
  };
  // "Are you the host?" on its own: the answer, and nothing else changes.
  if (who && onlyAsksWho(guestText)) return { plan: fixed({ text: who }), action: 'send', lang };
  if (plan.waitUpdate || plan.step || plan.urgent) return goOn();
  if (who) return { plan: fixed({ text: who }), action: 'send', lang };
  if (plan.who) return goOn();
  if (plan.silent || plan.leak) return { plan, action: 'send', lang };

  // An answer to something else: no reasons, nothing said before; before the
  // handover no host, after it no speed promises or holding sentences.
  const bad = wait.handedAtMs ? (x) => SPEED_RE.test(x) || HOLDING_RE.test(x) : (x) => HOST_RE.test(x);
  const parts = sentencesOf(plan.text);
  const kept = parts.filter((x) => !bad(x) && !CAUSE_RE.test(x) && !sent.has(norm(x)));
  if (kept.length === parts.length) return { plan, action: 'send', lang };
  if (kept.length) return { plan: { ...plan, text: kept.join(' ') }, action: 'send', lang };
  if (plan.escalate) return { plan: { ...plan, text: wait.handedAtMs && isNew(PASSED_ON[lang]) ? PASSED_ON[lang] : '' }, action: 'send', lang };
  return goOn();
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
  WAITS_COLLECTION, MAX_STEPS, MAX_UPDATES, UPDATE_EVERY_MS, REPEAT_EVERY_MS, REPEAT_FOR_MS, WAIT_MAX_MS, SAID_WINDOW_MS,
  STEP_INTRO, STEPS, EARLY_REPLY, HANDOVER, WHO_REPLY, UPDATES, PASSED_ON, SOLVED_REPLY, SPEED_RE,
  REPEAT_KINDS, openWait, waitContextLines, stepList, applyWait, asksWho, offersBagStorage,
  sentencesOf, newRepeat, repeatDecision, repeatPayload,
};
