'use strict';

// A guest who cannot get in, and other real emergencies (owner, 12 and 13 Dec:
// a guest waited outside their new room for almost 3 hours and kept getting
// "The host will message you shortly" from the host's own number).
//
// Alert levels:
// 1. The guest can fix it (old booking signed in, page not refreshed, wrong
//    door, round button on the handle, QR screenshot): up to 2 different
//    steps, as "we", without a word about the host and WITHOUT an alert.
// 2. It can wait (TV, slow WiFi, towels): not here, one normal [ESCALATE].
// 3. A real emergency (the steps did not help, the QR system is down,
//    flooding, security): one handover as the virtual assistant and an urgent
//    alert, repeated every 10 minutes for an hour at most, on the owner's
//    phone. Then at most 3 updates, one per 20 minutes at most, then nothing.
//
// All texts are the owner's, word for word. A sentence is never sent twice,
// and the bot never says why something does not work. The model only says, with
// tags, what kind of message the guest wrote and which step fits ([STEP:...],
// [SOLVED], [WHO], [WAIT_UPDATE], [KA] = reply in Georgian).
//
// State: whatsapp_urgent_waits/{phone} (server only) = { wait, repeat }.
// Pure module: the worker (index.js) reads and writes the state.

const { SEED: KB } = require('./knowledge/knowledgeBase');
const { GLASS_DOOR_PHOTO } = require('./videos');

const MIN = 60 * 1000;
const WAITS_COLLECTION = 'whatsapp_urgent_waits';
const MAX_STEPS = 2;
const MAX_UPDATES = 3;
const UPDATE_EVERY_MS = 20 * MIN;
const REPEAT_EVERY_MS = 10 * MIN;
const REPEAT_TIMES = 6; // after the first push: one hour
// A wait nobody touched for this long is over: the next urgent message starts a new one.
const WAIT_MAX_MS = 3 * 60 * MIN;
// "Never the same sentence twice" looks back this far: a new problem days later starts fresh.
const SAID_WINDOW_MS = 12 * 60 * MIN;

const PAGE = KB.properties.shartava.checkinPageUrl;

// The owner's messages (13 Dec). The number is the one in the owner's list.
const STEPS = {
  SIGNIN: { // 1
    en: `Please tap "Sign out" at the top of the check-in page, then sign in again with your new booking's details: ${PAGE}`,
    ka: `გვერდის ზემოთ დააჭირეთ „Sign out“-ს, შემდეგ კი ხელახლა შედით ახალი ჯავშნის დეტალებით: ${PAGE}`,
  },
  NAME: { // 2
    en: `Please try again. Enter your first and last name exactly as on the reservation and the first day of your booking: ${PAGE}`,
    ka: `გთხოვთ თავიდან სცადეთ. ჩაწერეთ სახელი და გვარი ზუსტად როგორც რეზერვაციაში გაქვთ მითითებული და ჯავშნის პირველი დღე: ${PAGE}`,
  },
  REFRESH: { // 3
    en: `Please refresh the page, the code should show then. ${PAGE}`,
    ka: `გთხოვთ გადატვირთეთ გვერდი, წესით უნდა გამოჩნდეს კოდი. ${PAGE}`,
  },
  QR: { // 3, for the QR code
    en: `Please refresh the page, the QR should show then. ${PAGE}`,
    ka: `გთხოვთ გადატვირთეთ გვერდი, წესით უნდა გამოჩნდეს QR. ${PAGE}`,
  },
  ARRIVAL: { // 4
    en: 'Scroll down on the check-in page and follow the photos.',
    ka: 'შესვლის ინსტრუქციის გვერდზე ჩამოსქროლეთ ქვემოთ და მიყევით სურათებს.',
  },
  LOCK: { // 5
    en: "Please don't press the round button on the door handle. First touch the screen; when the digits appear, enter the code and press #.",
    ka: 'გთხოვთ არ დააჭიროთ სახელურზე მრგვალ ღილაკს. ჯერ შეეხეთ ეკრანს, ციფრები რომ გამოჩნდება შეიყვანეთ კოდი და ბოლოს დააჭირეთ #.',
  },
  MAINDOOR: { // 6, with the glass door photo
    en: 'Are you at the glass door on the right side of the building, to the left of the corner? It should have a smart lock on it.',
    ka: 'შენობის მარჯვენა მხარეს, კუთხიდან მარცხნივ, შუშის კართან ხართ? სმარტ საკეტი უნდა ეყენოს.',
    photo: true,
  },
  ATDOOR: { // 7
    en: 'The code is 13 24 13#. Touch the screen so the digits appear, type the code and press #.',
    ka: 'კოდია 13 24 13#. შეეხეთ ეკრანს, რომ ციფრები გამოჩნდეს, აკრიფეთ კოდი და ბოლოს დააჭირეთ #.',
  },
  ROOMS_DOOR: { // 8, with the glass door photo
    en: 'On the right side of the building, on the Clean House side, in the left corner: the glass door with the smart lock.',
    ka: 'შენობის მარჯვენა მხარეს, სუფთა სახლის მხარეს, კუთხეში მარცხნივ, შუშის კარი სმარტ საკეტით.',
    photo: true,
  },
  APARTMENTS_DOOR: { // 9
    en: `Your entrance is the black door in the right corner, on the right side of the building. Open it with the QR code. The QR is on your check-in page: ${PAGE}`,
    ka: `თქვენი შესასვლელი შენობის მარჯვენა მხარეს, მარჯვენა კუთხეშია, შავი კარი. QR კოდით გააღეთ კარი. QR შესვლის ინსტრუქციების გვერდზეა: ${PAGE}`,
  },
  SCREENSHOT: { // 10
    en: `The QR code changes every day, so a screenshot won't work. Please open the page directly: ${PAGE}`,
    ka: `QR კოდი ყოველდღე იცვლება, ამიტომ სქრინშოტი არ იმუშავებს. გთხოვთ, გვერდი პირდაპირ გახსნათ: ${PAGE}`,
  },
  QRSYSTEM: { // 11, only while the QR code has not been updated (qrWatch.js)
    en: "Sorry, the QR code system isn't working. I'll write to the company so they change the code.",
    ka: 'ბოდიში, QR კოდის სისტემა არ მუშაობს, მივწერთ კომპანიას რომ შეცვალონ კოდი.',
  },
  FORM: { // 12
    en: `Please fill in the check-in form first, your entrance instructions will appear on the same page: ${PAGE}`,
    ka: `ჯერ შეავსეთ ჩეკ-ინის ფორმა, შესვლის ინსტრუქცია იგივე გვერდზე გამოჩნდება: ${PAGE}`,
  },
};
// 13
const HANDOVER = {
  en: "I'm a virtual assistant. Unfortunately I can't solve this, so I've passed it to the host, who will write to you here as soon as possible.",
  ka: 'ვირტუალური ასისტენტი ვარ, სამწუხაროდ პრობლემას ვერ ვაგვარებ, ამიტომ მასპინძელს გადავეცი და რაც შეიძლება მალე მოგწერთ.',
};
// 14
const WHO_REPLY = {
  en: "I'm a virtual assistant and I answer guests' messages. The host will write to you here.",
  ka: 'ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ. მასპინძელი აქვე მოგწერთ.',
};
// 15, 16, 17
const UPDATES = {
  en: [
    "The host hasn't replied yet, I've reminded them again.",
    "Still no reply from the host, sorry for the wait. I've reminded them again.",
    "I'm still trying to reach the host. They'll see all your messages here.",
  ],
  ka: [
    'მასპინძელს ჯერ არ უპასუხია, კიდევ ერთხელ შევახსენეთ.',
    'მასპინძელს ჯერ კიდევ არ უპასუხია, ბოდიშს გიხდით ლოდინისთვის. კიდევ ერთხელ შევახსენეთ.',
    'ისევ ვცდილობთ მასპინძელთან დაკავშირებას. აქ დაწერილ ყველა შეტყობინებას ნახავს.',
  ],
};
// 15, before the existing bag storage message.
const BAGS_INTRO = { en: 'While you wait, you can leave your bags:', ka: 'სანამ ელოდებით, ბარგის დატოვება შეგიძლიათ:' };

// Too early, and nobody said the room is ready: not a lockout (owner, 13 Dec). Existing texts.
const EARLY_REPLY = {
  en: `Your door code will appear on your check-in page from 3pm, sometimes a bit earlier if your apartment gets cleaned ahead of schedule: ${PAGE}`,
  ka: KB.policies.checkin.doorCodeTimingKa,
};
// No "host" outside the handover and the who-are-you answer (owner, 16 Dec).
const PASSED_ON = { en: "We've noted that too.", ka: 'ესეც გავითვალისწინეთ.' };
const SOLVED_REPLY = { en: 'Have a comfortable stay, and if you need anything, just message me.', ka: 'კომფორტულად დასვენებას გისურვებთ, თუ რაიმე დაგჭირდებათ, მოგვწერეთ.' };

/** 'rooms' (0-: glass door, smart lock), 'apartments' (6-/7-: black door, QR code) or null (unit not known). */
const unitGroup = (roomCode) => {
  const c = String(roomCode || '').trim();
  if (/^0-/.test(c)) return 'rooms';
  return /^[67]-/.test(c) ? 'apartments' : null;
};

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
// The answer to "Are you at the glass door ...?"
const YES_RE = /^(?:yes|yeah|yep|yup|yea|ya|correct|sure|ok|okay|exactly|(?:i am|i'm|we are|we're)(?! (?:not|at|in front|by|near))|კი|დიახ|ხო|სწორია|да)(?![\p{L}])/iu;
const NO_RE = /^(?:no|nope|nah|not|we are not|we're not|i am not|i'm not|არა|არ ვარ|нет)(?![\p{L}])/iu;

// Another door than the glass door, also after a "yes".
const OTHER_DOOR_RE = /\bblack\b|\b(?:entrance|entry|door) (?:no\.? ?|number )?(?:3|three)\b|\b(?:3rd|third) (?:entrance|entry|door)\b|\bleft side\b|შავ|მე-?3|მესამე|მარცხენა მხარ/i;

/** The newest step was the question "Are you at the glass door?": a plain "yes" is an answer, not an "ok". */
const awaitsDoorAnswer = (wait) => !!wait && !wait.handedAtMs && (wait.steps || []).at(-1) === 'MAINDOOR';

/**
 * The open wait, or null: a problem being solved or handed over, with no Host
 * message since, touched in the last 3 hours.
 */
function openWait(state, latestOwnerMs, nowMs) {
  const w = state?.wait;
  if (!w || !Number.isFinite(w.openedAtMs)) return null;
  if (Number.isFinite(latestOwnerMs) && latestOwnerMs >= w.openedAtMs) return null;
  return nowMs - lastTouched(w) > WAIT_MAX_MS ? null : w;
}
const lastTouched = (w) => Math.max(w.openedAtMs, Number(w.alertedAtMs) || 0, Number(w.lastTextAtMs) || 0);

/**
 * An urgent alert went out for this chat in the last 3 hours and nobody said it
 * is solved, also when the host wrote since. A guest who then still cannot get
 * in is the same emergency: the alert goes out at once, not after new steps.
 */
function recentEmergency(state, nowMs) {
  const w = state?.wait;
  return !!w && Number.isFinite(w.alertedAtMs) && Number.isFinite(w.openedAtMs) && nowMs - lastTouched(w) <= WAIT_MAX_MS;
}

const KIND_TEXT = {
  LOCKOUT: 'the guest has a problem getting in',
  ISSUE: 'flooding or a security issue',
  WAITING: 'the guest is waiting for someone',
};

// When each step fits. `for`: only these units ('rooms' = 0-, 'apartments' = 6- and 7-).
const STEP_WHEN = {
  SIGNIN: { when: 'they have a new booking (or new dates) and the page shows the old or an ended booking' },
  NAME: { when: 'the page does not find or cannot verify their booking' },
  REFRESH: { when: 'the page shows a countdown or does not show the door code' },
  LOCK: { when: 'a smart lock does not open or react although they have its code, its keypad is red or shows an error, or their photo shows a smart lock that looks locked or red' },
  ARRIVAL: { when: 'they do not know where to go or where the codes are, or ask whether a code will work' },
  MAINDOOR: { for: 'rooms', when: 'the main door (the door of the building) does not open, or a door does not open and they do not say which one' },
  ATDOOR: { for: 'rooms', when: 'they say they are at the glass door, or they ask for the code of the glass door or the main door' },
  WRONGDOOR: { for: 'rooms', when: 'they say they are at another entrance than the glass door: the black door, entrance 3, the left side of the building, a door that asks for a QR code' },
  'WRONGDOOR ': { for: 'apartments', when: 'they say they are at another entrance than the black door (the glass door, entrance 3, the left side of the building), or the door of the building does not open and they do not say which door it is' },
  QR: { for: 'apartments', when: 'their QR code does not show, or does not open the black door or the elevator' },
  SCREENSHOT: { for: 'apartments', when: 'they use a screenshot or a saved picture of the QR code' },
  NONE: { when: 'none of these fits, or the smart lock is dead (its screen stays dark when they touch it, or the battery is empty)' },
};
const UNIT_NAMES = { rooms: 'units starting 0-', apartments: 'units starting 6- or 7-' };
/** The step tags with when each fits, for the prompt; `given` (ids) are left out; `group`: only that unit's steps. */
const stepList = (given = [], group = null) => Object.entries(STEP_WHEN)
  .map(([key, s]) => ({ id: key.trim(), ...s }))
  .filter((s) => !given.includes(s.id) && (!group || !s.for || s.for === group))
  .map((s) => `[STEP:${s.id}] ${s.for && !group ? `(only ${UNIT_NAMES[s.for]}) ` : ''}${s.when}`).join('; ');

// Steps as the model knows them: the two wrong-door messages are one tag.
const tagOf = (id) => (id === 'ROOMS_DOOR' || id === 'APARTMENTS_DOOR' ? 'WRONGDOOR' : id);

/**
 * The model's rules while a problem is open, for the per-guest part of the
 * prompt ([] when none is open).
 */
function waitContextLines(wait, nowMs, roomCode = '') {
  if (!wait) return [];
  const min = Math.max(0, Math.round((nowMs - wait.openedAtMs) / MIN));
  const problem = KIND_TEXT[wait.kind] || 'urgent';
  const first = 'These rules come before every rule about waiting, holding messages, worried guests, lockouts already reported and [SILENT] (only ANGRY GUEST DETECTION comes first). Choose silently by the guest\'s newest message and never write which rule you chose. Where a rule says only a tag, write no text at all: the system writes the message. Add [KA] next to the tag when your reply would be in Georgian.';
  const common = `1. They say it is solved (it opened, it works now, they are in): only [SOLVED].
2. They ask who you are, whether you are the host, or whether you are a bot: [WHO], together with the tag of the last rule when the message also says the problem is still there.
3. Something that is not about this problem: a question this prompt answers (WiFi, parking, bags): only that answer. A request (late checkout, extra nights, something broken, a refund): the reply of its own scenario with its [ESCALATE]. A different urgent problem (for example flooding): its own scenario.`;
  if (!wait.handedAtMs) {
    const given = (wait.steps || []).map(tagOf);
    const door = awaitsDoorAnswer(wait) ? ' You just asked whether they are at the glass door: when they say yes (also when it still does not open), [STEP:ATDOOR]; when they say no or name another door, [STEP:WRONGDOOR].' : '';
    return [`
PROBLEM BEING SOLVED: ${problem}, since ${min} minutes. ${first} Never mention the host, the owner, the team or an alert.
${common}
4. They only agree or say they will try ("ok", "yes please", "one moment"): only [SILENT].
5. Everything else, because it is not solved yet: it still does not work, "hello?", what is happening, where to go, another photo of the same problem, or a guess or question about why it does not work or whether it will (never explain, agree or disagree): only the tag of the next step that fits.${door} Steps already given: ${given.join(', ') || 'none'}. ${stepList(given, unitGroup(roomCode))}.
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
 * and only once per stay. Never when the bag storage door itself (the glass
 * door of the 0- rooms) is the one that does not open.
 */
function offersBagStorage({ kind, property, arrivalDay, guestTexts, assistantTexts, steps = [] }) {
  const bag = KB.policies.bagStorage;
  if (kind === 'ISSUE' || String(property || '').toLowerCase() !== 'shartava') return false;
  if (steps.some((s) => s === 'MAINDOOR' || s === 'ATDOOR')) return false;
  if ((assistantTexts || []).some((t) => String(t || '').includes(bag.reply.en) || String(t || '').includes(bag.reply.ka) || String(t || '').includes(`[VIDEO_SENT:${bag.mediaId}]`))) return false;
  const said = (guestTexts || []).some((t) => LUGGAGE_RE.test(String(t || '')));
  return said || (kind === 'LOCKOUT' && arrivalDay === true);
}

// The guest's last messages say they have no way into their room.
const STUCK_RE = /\b(?:can(?:'|’)?t|cannot|can not|couldn(?:'|’)?t|unable to|not able to)\s+(?:still\s+)?(?:check[ -]?in|get (?:in|inside|into)|enter|open the door)\b|\b(?:at|by|in front of) the (?:\w+ )?(?:door|building|entrance)\b|\b(?:outside|downstairs|locked out)\b|\bdoor (?:still )?(?:does(?:n(?:'|’)?t| not)|won(?:'|’)?t) open\b|ვერ შევ|ვერ შემ|ვერ ვხსნი|კართან|კარი (?:ისევ )?არ იღება|გარეთ|ქვემოთ ველ/i;
// A step about a door or the QR code of a guest whose check-in is open: they are trying to get in.
const DOOR_STEPS = ['LOCK', 'MAINDOOR', 'ATDOOR', 'ROOMS_DOOR', 'APARTMENTS_DOOR', 'QR', 'SCREENSHOT', 'QRSYSTEM'];
// Steps that are also right before 15:00 (the glass door is the bag storage door).
const ANY_HOUR_STEPS = ['SIGNIN', 'NAME', 'MAINDOOR', 'ATDOOR', 'ROOMS_DOOR', 'APARTMENTS_DOOR'];

// The guest has no code to type.
const NO_CODE_RE = /\b(?:no|without|not (?:see|get|have|find)(?:ing)?) (?:a |the |any |my )?(?:door )?code\b|\b(?:not|n't|never) (?:\w+ )?(?:show|appear|visible|there)|countdown|არ ჩანს|არ გამოჩნ|ვერ ვხედავ|კოდი არ (?:არის|მაქვს)/i;
const QR_RE = /\bqr\b|ქიუარ|კუარ/i;
// The guest talks about the door of their own room, not about the building's door.
const ROOM_DOOR_RE = /\b(?:room|inside|hallway|corridor|second door|other door)\b|ოთახ|შიგნით|დერეფ|მეორე კარ/i;

const NEW_BOOKING_RE = /\b(?:new|another|second) (?:booking|reservation|dates)\b|(?:ახალი|სხვა|მეორე) (?:ჯავშ|რეზერვ|თარიღ)/i;

// The host told the guest that the room is ready or that they can come in or move.
const HOST_READY_RE = /\bready\b|\byou can (?:come|move|enter|go (?:in|up)|check[ -]?in|get in)\b|\bunlock|\bcome in\b|მზად არის|მზადაა|შეგიძლიათ (?:შეხვიდეთ|მობრძანდეთ|გადახვიდეთ)|გავხსნი|გახსნილია/i;
const hostSaidReady = (hostTexts) => (hostTexts || []).some((t) => HOST_READY_RE.test(String(t || '')));

// Waiting for one of these can wait: a normal alert, whatever tag the model chose.
const CAN_WAIT_RE = /\b(?:towels?|(?:bed ?)?sheets?|linens?|bedding|pillows?|blankets?|clean(?:er|ers|ing|ed)?|housekeep\w*|laundry|iron|hair ?dryer|tv|television|wi-?fi|internet|repairs?|repairman|handyman|fix(?:ed)?|toilet paper|shampoo|soap)\b|პირსახოც|თეთრეულ|ზეწარ|ბალიშ|საბან|დამლაგებ|დალაგ|დასუფთავ|სარეცხ|რეცხვ|უთო|ტელევიზ|ინტერნეტ|ვაიფაი|შეკეთ|ხელოსან|полотен|уборк|бель/i;
const CHECK_REPLY = { en: "We'll check and get back to you.", ka: 'შევამოწმებთ და მოგწერთ.' };

const NIGHT_RE = /If this is urgent please call the night contact number: \+\d+\.?/i;

/** The QR code matters for this plan: the worker then reads when the code was last updated (qrWatch.js). */
const needsQrCheck = (plan, guestText, roomCode) => !!plan && unitGroup(roomCode) !== 'rooms'
  && (['QR', 'SCREENSHOT'].includes(plan.step) || ((plan.step || plan.urgent === 'LOCKOUT') && QR_RE.test(withoutMarks(guestText))));

/**
 * The step to give for the model's tag: fitted to the guest's unit (a 0- guest
 * has no QR code, a 6-/7- guest does not use the glass door), to what was given
 * before, and to the state of the QR system. null = nothing fits.
 */
function resolveStep(plan, { group, given, guestText, qrStale, awaitsAnswer }) {
  const words = withoutMarks(guestText).replace(/’/g, "'").trim();
  let id = plan.step;
  if (awaitsAnswer) {
    if (NO_RE.test(words) || OTHER_DOOR_RE.test(words)) id = 'WRONGDOOR';
    else if (YES_RE.test(words)) id = 'ATDOOR';
  }
  if (id === 'NONE') return null;
  // No step named: no code to see -> refresh, otherwise the photos on the page.
  if (!id) id = NO_CODE_RE.test(words) ? 'REFRESH' : 'ARRIVAL';
  if (id === 'REFRESH' && group !== 'rooms' && QR_RE.test(words)) id = 'QR';
  if (id === 'QR' || id === 'SCREENSHOT') {
    if (group === 'rooms') id = 'WRONGDOOR';
    else if (qrStale) return 'QRSYSTEM';
  }
  if ((id === 'MAINDOOR' || id === 'ATDOOR') && group === 'apartments') id = 'WRONGDOOR';
  // They know where the glass door is by now: the next thing is its code.
  if (id === 'MAINDOOR' && (given.includes('ROOMS_DOOR') || given.includes('MAINDOOR'))) id = 'ATDOOR';
  if (id === 'WRONGDOOR') id = { rooms: 'ROOMS_DOOR', apartments: 'APARTMENTS_DOOR' }[group] || 'ARRIVAL';
  if ((id === 'MAINDOOR' || id === 'ATDOOR') && !group) id = 'ARRIVAL';
  if (id === 'LOCK' && NO_CODE_RE.test(words)) id = 'REFRESH';
  // The glass door's message already said how to type a code: again only for the door of the room.
  if (id === 'LOCK' && given.includes('ATDOOR') && !ROOM_DOOR_RE.test(words)) return null;
  return STEPS[id] ? id : null;
}

/**
 * Applies these rules to a parsed reply (after the leak check).
 *   plan: parseAiReply() plan; wait: openWait() result
 *   assistantTexts: the bot's messages of the last 12 hours (SAID_WINDOW_MS)
 *   ctx: { roomCode, property, arrivalDay, checkinOpen ('yes'|'no'|'unknown'), formFilled,
 *     hostTexts (last 24 hours), guestTexts (newest first), stayTexts (all bot messages of the stay),
 *     emergency (recentEmergency()), lastUpdateAtMs (of this chat), qrStale (qrWatch.js) }
 * Returns { plan, action, wait?, solved?, dueMs?, firstAlert?, lang }:
 *   action 'send'   deliver the plan; then store `wait` when it is set (null: the problem is over)
 *   action 'defer'  nothing to send yet: keep the guest's messages and run again at dueMs
 * plan.urgent: an urgent alert. plan.pushOnly: without WhatsApp. plan.reminder: the push
 * of an update, one push, no new series of repeats. `firstAlert`: a new emergency, which
 * the host is told about also during the quiet time after their own message (quietWait()).
 * With no wait and no such problem the plan comes back unchanged.
 */
function applyWait(parsed, { wait, nowMs, guestText, assistantTexts = [], ctx = {} }) {
  const guestTexts = ctx.guestTexts || [guestText];
  let plan = parsed;
  const lang = replyLanguage(plan, guestText, guestTexts);
  if (!plan || plan.angry) return { plan, action: 'send', lang };
  const group = unitGroup(ctx.roomCode);
  const said = assistantTexts.map(norm).join(' | ');
  const isNew = (t) => !said.includes(norm(t));
  const sent = sentSentences(assistantTexts);
  const noAlert = { urgent: null, pushOnly: false, reminder: false, escalate: false, qrSystem: false };
  const fixed = (over) => { const { leak, ...rest } = plan; return { ...rest, silent: false, videoId: null, ...noAlert, ...over }; };
  const night = (String(plan.text || '').match(NIGHT_RE) || [''])[0];
  const who = (plan.who || asksWho(guestText)) && isNew(WHO_REPLY[lang]) ? WHO_REPLY[lang] : '';
  const join = (...parts) => parts.filter(Boolean).join('\n\n');
  const photoOf = (id) => (STEPS[id].photo ? GLASS_DOOR_PHOTO : null);
  const send = (over, rest = {}) => ({ plan: fixed(over), action: 'send', lang, ...rest });

  /** The next update that was not sent, with the bag storage (and its photos) on the first one for a guest with luggage. */
  const nextUpdate = (w) => {
    const n = (Number(w.updates) || 0) < MAX_UPDATES ? UPDATES[lang].findIndex(isNew) : -1;
    if (n < 0) return null;
    const bag = KB.policies.bagStorage;
    return n === 0 && offersBagStorage({ ...ctx, kind: w.kind, guestTexts, assistantTexts: ctx.stayTexts || assistantTexts, steps: w.steps })
      ? { text: join(UPDATES[lang][n], BAGS_INTRO[lang], bag.reply[lang]), videoId: bag.mediaId } : { text: UPDATES[lang][n], videoId: null };
  };

  /** The next move about the problem `w` while it is not handed over: a step, or the handover with the alert. */
  const advance = (w) => {
    const given = w.steps || [];
    // An emergency that goes on (or was reported in the quiet time) is alerted once, not again with every message.
    const alerted = Number.isFinite(w.alertedAtMs);
    const alert = (over = {}) => ({ urgent: w.kind, pushOnly: !!ctx.emergency && w.kind === 'LOCKOUT', escalate: true, ...over });
    const now = { ...w, lastTextAtMs: nowMs };
    const id = w.kind === 'LOCKOUT' ? resolveStep(plan, { group, given, guestText, qrStale: ctx.qrStale, awaitsAnswer: awaitsDoorAnswer(w) }) : null;
    // Early for a room that is not ready: the time the code appears, no alert.
    const early = ctx.checkinOpen === 'no' && !hostSaidReady(ctx.hostTexts);
    if (w.kind === 'LOCKOUT' && early && !ctx.emergency && !ANY_HOUR_STEPS.includes(id) && isNew(EARLY_REPLY[lang])) {
      return send({ text: join(who, ctx.formFilled === false ? STEPS.FORM[lang] : EARLY_REPLY[lang]) }, wait ? { wait: now } : {});
    }
    if (id === 'QRSYSTEM' && isNew(STEPS.QRSYSTEM[lang])) {
      return send({ text: join(who, STEPS.QRSYSTEM[lang], night), ...(alerted ? {} : alert({ qrSystem: true })) }, { wait: { ...now, stuck: true, steps: [...given, id], alertedAtMs: alerted ? w.alertedAtMs : nowMs }, firstAlert: !alerted });
    }
    const stuck = w.stuck || (!early && DOOR_STEPS.includes(id) && ctx.checkinOpen === 'yes');
    // "Are you at the glass door?" is a question, not yet a step.
    const used = given.filter((s) => s !== 'MAINDOOR').length;
    if (id && used < MAX_STEPS && !given.includes(id) && isNew(STEPS[id][lang])) {
      const again = !!ctx.emergency && !alerted && stuck;
      return send({ text: join(who, STEPS[id][lang]), videoId: photoOf(id), ...(again ? alert() : {}) }, { wait: { ...now, stuck, steps: [...given, id], ...(again ? { alertedAtMs: nowMs } : {}) }, firstAlert: again });
    }
    const urgent = w.kind !== 'LOCKOUT' || (stuck && (!early || !!ctx.emergency));
    const text = isNew(HANDOVER[lang]) ? HANDOVER[lang] : null;
    // It can wait (not at the door, or before 15:00): the handover and one normal alert, then the usual rules again.
    if (!urgent) return send({ text: text || who, escalate: true }, { wait: null });
    // Told about the host before in this chat: the next update, if one is left and 20 minutes are over.
    const due = (Number(w.lastUpdateAtMs) || -Infinity) + UPDATE_EVERY_MS;
    const left = text ? null : nextUpdate(w);
    if (alerted && !text) {
      if (!left) return send({ text: who, silent: !who });
      if (nowMs < due) return { plan: fixed({ text: '' }), action: 'defer', dueMs: due, lang };
    }
    const up = left && nowMs >= due ? left : null;
    return send(
      { text: join(text || up?.text || who, night), videoId: up?.videoId || null, ...(alerted ? (up ? { ...alert(), pushOnly: true, reminder: true } : {}) : alert()) },
      { wait: { ...now, stuck: true, handedAtMs: nowMs, alertedAtMs: alerted ? w.alertedAtMs : nowMs, updates: up ? 1 : 0, ...(up ? { lastUpdateAtMs: nowMs } : {}) }, firstAlert: !alerted },
    );
  };

  // "I have a new booking" with a screenshot, and only "let me check" for it: that is the sign-in step.
  if (!wait && !plan.step && !plan.urgent && !plan.silent && HOLDING_RE.test(plan.text) && /\[image\]/.test(guestText) && NEW_BOOKING_RE.test(guestText)) {
    plan = { ...plan, step: 'SIGNIN', text: '', escalate: false };
  }
  // "No one came with the towels" is not an emergency.
  if (!wait && plan.urgent === 'WAITING' && CAN_WAIT_RE.test(withoutMarks(guestText)) && !STUCK_RE.test(guestText)) return send({ text: join(who, CHECK_REPLY[lang], night), escalate: true });
  const kind = plan.urgent || (!wait && plan.step ? 'LOCKOUT' : null);
  const sameProblem = wait && (!kind || kind === wait.kind || kind === 'WAITING');

  if (kind && !sameProblem) {
    // "How do we get in?" without the form: the page has no steps for them yet.
    if (kind === 'LOCKOUT' && plan.step === 'ARRIVAL' && ctx.formFilled === false && isNew(STEPS.FORM[lang])) return send({ text: join(who, STEPS.FORM[lang]) });
    const stuck = kind !== 'LOCKOUT' || (plan.urgent === 'LOCKOUT' && plan.step !== 'SIGNIN') || guestTexts.slice(0, 10).some((t) => STUCK_RE.test(String(t || '')));
    return advance({ kind, stuck, openedAtMs: nowMs, lastTextAtMs: nowMs, steps: [], alertedAtMs: null, handedAtMs: null, updates: 0, ...(ctx.lastUpdateAtMs ? { lastUpdateAtMs: ctx.lastUpdateAtMs } : {}) });
  }

  if (!wait) {
    // "The host will write to you here" is only true when the host is told: one normal alert.
    if (who) {
      const rest = plan.silent || plan.leak ? '' : sentencesOf(plan.text).filter((x) => !sentencesOf(WHO_REPLY[lang]).map(norm).includes(norm(x))).join(' ');
      return send({ text: join(who, HOLDING_RE.test(rest) || asksAssistant(rest) ? '' : rest), videoId: plan.videoId, escalate: true });
    }
    // Tags that only mean something in an open wait: the owner gets it.
    if (!plan.text && !plan.videoId && (plan.waitUpdate || plan.solved || plan.who)) return send({ escalate: !plan.solved, silent: !!plan.solved });
    return { plan, action: 'send', lang };
  }

  if (plan.solved) return send({ text: isNew(SOLVED_REPLY[lang]) ? SOLVED_REPLY[lang] : '', silent: !isNew(SOLVED_REPLY[lang]) }, { wait: null, solved: true });

  // "Ok please", "I will try": they are on it, nothing to add. ("Yes" to the question about the door is an answer.)
  const answersDoor = awaitsDoorAnswer(wait) && (YES_RE.test(withoutMarks(guestText).trim()) || NO_RE.test(withoutMarks(guestText).trim()));
  if (!answersDoor && isAgreeing(guestText)) return send({ silent: true });

  const goOn = () => {
    if (!wait.handedAtMs) return advance(wait);
    if (who) return send({ text: who });
    const up = nextUpdate(wait);
    if (!up) return send({ silent: true }); // 3 updates are out: nothing more, to nobody
    const dueMs = (Number(wait.lastTextAtMs) || wait.handedAtMs) + UPDATE_EVERY_MS;
    if (nowMs < dueMs) return { plan: fixed({ text: '' }), action: 'defer', dueMs, lang };
    // "I've reminded them again" is true: the owner's phone gets one push with every update.
    return send({ ...up, urgent: wait.kind, pushOnly: true, reminder: true, escalate: true }, { wait: { ...wait, lastTextAtMs: nowMs, lastUpdateAtMs: nowMs, updates: (Number(wait.updates) || 0) + 1 } });
  };
  // "Are you the host?" on its own: the answer, and nothing else changes.
  if (who && onlyAsksWho(guestText)) return send({ text: who });
  if (answersDoor || plan.waitUpdate || plan.step || plan.urgent) return goOn();
  if (who) return send({ text: who });
  if (plan.who) return goOn();
  if (plan.silent || plan.leak) return { plan, action: 'send', lang };

  // An answer to something else: no reasons, nothing said before; before the
  // handover no host, after it no speed promises or holding sentences.
  const bad = wait.handedAtMs ? (x) => SPEED_RE.test(x) || HOLDING_RE.test(x) : (x) => HOST_RE.test(x);
  const parts = sentencesOf(plan.text);
  const kept = parts.filter((x) => !bad(x) && !CAUSE_RE.test(x) && !sent.has(norm(x)));
  if (kept.length === parts.length) return { plan, action: 'send', lang };
  if (kept.length) return { plan: { ...plan, text: kept.join(' ') }, action: 'send', lang };
  // "I've passed this on to the host" while nobody was told: that is the handover.
  if (!wait.handedAtMs && plan.escalate && parts.some((x) => HOST_RE.test(x))) {
    plan = { ...plan, step: 'NONE' };
    return goOn();
  }
  if (plan.escalate) return { plan: { ...plan, text: wait.handedAtMs && isNew(PASSED_ON[lang]) ? PASSED_ON[lang] : '' }, action: 'send', lang };
  return goOn();
}

/**
 * The wait to store when a new emergency was alerted during the quiet time
 * after the host's message: the alert is out, the guest got nothing yet. The
 * run at the end of the quiet time writes to the guest and does not alert again.
 */
function quietWait(result, wait, nowMs) {
  const base = wait || result.wait;
  return { ...base, kind: result.wait.kind, stuck: true, steps: wait?.steps || [], handedAtMs: null, updates: 0, openedAtMs: wait?.openedAtMs || nowMs, lastTextAtMs: nowMs, alertedAtMs: nowMs };
}

// ---- Repeated urgent push ---------------------------------------------------

// An angry guest is one urgent alert, without repeats.
const REPEAT_KINDS = ['lockout', 'issue', 'waiting', 'qr'];

/**
 * A new repeat series for one urgent alert. `payload` is the first push's payload (title, body, url, tag, ack).
 * `times` repeats after the first push, `everyMs` apart (the QR watch has its own numbers: qrWatch.js QR_REPEAT).
 */
function newRepeat({ id, ackToken, payload, nowMs, everyMs = REPEAT_EVERY_MS, times = REPEAT_TIMES }) {
  return { id, ackToken, payload, startedAtMs: nowMs, count: 0, seenAtMs: null, everyMs, times };
}

const repeatEveryMs = (repeat) => repeat?.everyMs || REPEAT_EVERY_MS;

/**
 * What the repeat task number `n` (1, 2, ...) must do: { push: true, last } or
 * { push: false, reason }. Stops when the alert was opened, the owner wrote in
 * the chat, a newer alert took over, the problem is over (`fixed`), or its time
 * (normally one hour) is over. A task delivered twice pushes once.
 */
function repeatDecision({ repeat, id, n, latestOwnerMs, nowMs, fixed = false }) {
  if (!repeat || repeat.id !== id) return { push: false, reason: 'replaced by a newer alert' };
  if (repeat.seenAtMs) return { push: false, reason: 'the alert was opened' };
  if (fixed) return { push: false, reason: 'the problem is over' };
  if (Number.isFinite(latestOwnerMs) && latestOwnerMs >= repeat.startedAtMs) return { push: false, reason: 'the host replied' };
  if (Number(repeat.count) >= n) return { push: false, reason: 'already sent' };
  const everyMs = repeatEveryMs(repeat);
  const times = repeat.times || REPEAT_TIMES;
  // Half a step of slack: the last one may start a little late.
  if (n > times || nowMs - repeat.startedAtMs > (times + 0.5) * everyMs) return { push: false, reason: 'its time is over' };
  return { push: true, last: n >= times };
}

/** The repeat's payload: the first alert with how long it has been unanswered. */
function repeatPayload(repeat, n) {
  return { ...repeat.payload, body: `No answer for ${(n * repeatEveryMs(repeat)) / MIN} min. ${repeat.payload.body}` };
}

module.exports = {
  WAITS_COLLECTION, MAX_STEPS, MAX_UPDATES, UPDATE_EVERY_MS, WAIT_MAX_MS, SAID_WINDOW_MS,
  STEPS, EARLY_REPLY, HANDOVER, WHO_REPLY, UPDATES, BAGS_INTRO, PASSED_ON, SOLVED_REPLY, SPEED_RE,
  REPEAT_KINDS, unitGroup, openWait, recentEmergency, awaitsDoorAnswer, waitContextLines, stepList, needsQrCheck, applyWait, quietWait, asksWho, offersBagStorage,
  sentencesOf, newRepeat, repeatEveryMs, repeatDecision, repeatPayload,
};
