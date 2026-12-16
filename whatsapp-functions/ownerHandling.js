'use strict';

// The host is writing in the chat (owner, 16 Dec 2026). For 20 minutes after
// the host's last message (globals/config ownerMuteMinutes) the bot only
// answers what our facts fully cover (WiFi, check-in time, address, the door
// code on the page...). No holding reply, no price, no extension offer, nothing
// about what the host said or decided, never the host's words repeated or
// summarised; anything else is left to the host (silence). Real emergencies
// keep their urgent alert (index.js, before this check).
//
// A deal the host made in this chat (a price, an extension or a special deal in
// the host's messages of the last 14 days): the bot quotes no price or
// extension offer of its own: "We'll check and get back to you." and an alert.

const { HOLDING_LINE, isHolding, sentencesOf } = require('./replyGuards');
const { isWaitingNudge } = require('./ownerSilence');

const OWNER_HANDLING_MINUTES = 20;
const DEAL_LOOKBACK_DAYS = 14;

const HANDLING_CONTEXT_LINE = 'THE HOST IS HANDLING THIS CHAT: the host wrote here in the last 20 minutes. Reply only when the guest\'s newest message is fully answered by the facts in this prompt or the guest context (for example the WiFi, check-in or checkout times, the address, the check-in page and its door code, house facts). For anything else reply with only [SILENT]: the host answers it. Never use a holding sentence, never give a price, never offer or check extra nights or availability, never mention the host or what the host said or decided, and never repeat or summarise the host\'s messages. A real emergency still gets its urgent tag.';
const DEAL_CONTEXT_LINE = 'A deal with the host: the host already agreed a price, extra nights or a special deal with this guest in this chat. For any question about a price, an amount to pay or extra nights, reply only: We\'ll check and get back to you. [ESCALATE] (Georgian: შევამოწმებთ და მოგწერთ. [ESCALATE]) Never quote a price or offer of your own.';

// A price, an extension or booking offer, availability.
const PRICE_OR_EXTENSION_RE = /\d+\s*(?:gel|lari|lar|₾|ლარ)|(?:gel|₾)\s*\d|\bprices?\b|\bpaid in cash\b|\bextra nights?\b|\bextend\w*|\bextension\b|\bavailable\b|\bavailability\b|booking\.com|\bbook(?:ed|ing)? (?:the|it|them)\b|ფას|ლარ|დამატებით(?:ი)? ღამ|თავისუფალ/i;
const HOST_RE = /\bhosts?\b|\bowner\b|მასპინძელ/i;
const ASSISTANT_RE = /virtual assistant|ვირტუალური ასისტენტ/i;
// The host's own words: a deal (a price, an extension, a special or same price).
const DEAL_RE = /\d+\s*(?:gel|lari|lar|₾|ლარ)|(?:gel|lari|₾)\s*\d+|\bsame price\b|\bspecial (?:price|case|deal|offer)\b|\bdiscount\b|\bdeal\b|\bextend\w*|\bextension\b|\badditional (?:one )?nights?\b|\bextra nights?\b|იგივე ფას|ფასად|ფასდაკლ|დამატებით(?:ი)? ღამ/i;

const words = (t) => String(t || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** True when `text` repeats 5 words in a row from one of the host's messages. */
function repeatsHost(text, ownerTexts = []) {
  const grams = new Set();
  for (const o of ownerTexts) { const w = words(o); for (let i = 0; i + 5 <= w.length; i++) grams.add(w.slice(i, i + 5).join(' ')); }
  const w = words(text);
  for (let i = 0; i + 5 <= w.length; i++) if (grams.has(w.slice(i, i + 5).join(' '))) return true;
  return false;
}

/**
 * While the host handles the chat: may this reply go out? `plan` = the parsed
 * reply; ctx = { ownerTexts (the host's messages in this chat, newest window),
 * usedTool (check_availability or check_extension ran) }. Returns { allowed, reason }.
 */
function handlingGuard(plan, { ownerTexts = [], usedTool = false } = {}) {
  const no = (reason) => ({ allowed: false, reason });
  if (plan.silent || !String(plan.text || '').trim()) return no('silent');
  const text = String(plan.text);
  if (plan.escalate) return no('escalation');
  if (sentencesOf(text).flat().some(isHolding)) return no('holding');
  if (usedTool || PRICE_OR_EXTENSION_RE.test(text)) return no('price or extension');
  if (HOST_RE.test(text)) return no('host');
  if (ASSISTANT_RE.test(text)) return no('virtual assistant');
  if (repeatsHost(text, ownerTexts)) return no('repeats the host');
  return { allowed: true, reason: null };
}

/** True when one of the host's messages (this chat, last 14 days) agreed a price, extension or deal. */
const ownerDealIn = (ownerTexts = []) => ownerTexts.some((t) => DEAL_RE.test(String(t || '')));

/**
 * After a deal: a reply with a price or an extension offer becomes "We'll check
 * and get back to you." with an alert. Anything else, and urgent plans, unchanged.
 */
function dealGuard(plan, { ownerDeal = false, lang = 'en' } = {}) {
  if (!ownerDeal || plan.urgent || plan.silent || !plan.text) return plan;
  if (!PRICE_OR_EXTENSION_RE.test(String(plan.text))) return plan;
  return { ...plan, text: HOLDING_LINE[lang === 'ka' ? 'ka' : 'en'], escalate: true, videoId: null };
}

// Owner, 17 Dec: what the guest wrote while the host was handling the chat is
// never answered after the quiet time ends; only a NEW message after it gets a
// normal reply. The one exception is the emergency flow (kept for the end of
// the quiet time on purpose, urgentWait.js).

/**
 * How the host's quiet time applies to this batch. decision = ownerMuteDecision's
 * answer; latestOwnerMs = the host's newest message before the batch started;
 * quietChecked = this batch already had its quiet-time run (only the emergency
 * flow keeps a batch for the end of the quiet time). Returns
 * { quiet: true, endMs } (quiet rules: fact answers only, else silence),
 * { quiet: false, keepFromMs } (answer only the guest's messages from keepFromMs on),
 * or { quiet: false }.
 */
function quietPlan({ decision, nowMs, batchStartMs, lastMessageMs, latestOwnerMs, muteMinutes, quietChecked = false }) {
  if (decision?.action === 'defer') return { quiet: true, endMs: decision.deferUntilMs };
  if (decision?.action !== 'proceed' || !Number.isFinite(latestOwnerMs) || !Number.isFinite(batchStartMs)) return { quiet: false };
  const endMs = latestOwnerMs + muteMinutes * 60 * 1000;
  if (!(batchStartMs > latestOwnerMs && batchStartMs < endMs) || nowMs < endMs) return { quiet: false };
  if (Number.isFinite(lastMessageMs) && lastMessageMs >= endMs) return { quiet: false, keepFromMs: endMs };
  if (quietChecked) return { quiet: false };
  return { quiet: true, endMs };
}

const msOf = (t) => (typeof t?.toDate === 'function' ? t.toDate() : t instanceof Date ? t : new Date(t ?? NaN)).getTime();

/**
 * The guest's messages that came in while the host was handling the chat and got
 * no bot reply after them (the last day, at most 5, oldest first). `batchTexts` =
 * the messages being answered now, never listed.
 */
function leftToHost(messagesNewestFirst, { muteMinutes, nowMs, batchTexts = [] } = {}) {
  const skip = new Set(batchTexts.map((t) => String(t)));
  let lastOwnerMs = -Infinity;
  let held = [];
  for (const m of [...(messagesNewestFirst || [])].reverse()) {
    const ms = msOf(m.timestamp);
    if (m.role === 'owner') lastOwnerMs = ms;
    else if (m.role === 'assistant') held = [];
    else if (m.role === 'user' && ms - lastOwnerMs < muteMinutes * 60 * 1000 && nowMs - ms < 24 * 3600 * 1000 && !skip.has(String(m.content))) held.push(String(m.content || ''));
  }
  return held.filter(Boolean).slice(-5);
}

/** The context line telling the model those messages are left to the host (none when there are none). */
function leftToHostLines(messagesNewestFirst, opts) {
  const held = leftToHost(messagesNewestFirst, opts);
  if (!held.length) return [];
  const quoted = held.map((t) => `"${t.replace(/\s+/g, ' ').slice(0, 200)}"`).join(' ');
  return [`LEFT TO THE HOST: these earlier guest messages came in while the host was handling the chat and are left to the host: ${quoted}. Do not answer them or bring them up; answer only the guest's newest message (an open emergency in the lines above keeps its flow).`];
}

// A "Hello?" chasing messages left to the host (owner, 17 Dec): when the host has
// not written in the chat for 60 minutes, a push to the host only, nothing to the
// guest; under 60 minutes, silence.
const NUDGE_PUSH_AFTER_MINUTES = 60;
const MORE_NUDGES = [/^any news\b/i, /^waiting\b/i, /^(?:please )?(?:answer|reply)\b/i, /^hello\s+again[?!.]*$/i];

/** null (not such a nudge: the normal reply), 'silent' or 'push'. */
function heldNudgeAction({ held = [], guestText, lastOwnerMs, nowMs }) {
  if (!held.length) return null;
  const parts = String(guestText || '').replace(/([?!.])\s+/g, '$1\n').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!parts.length || !parts.every((l) => isWaitingNudge(l) || (l.length <= 60 && MORE_NUDGES.some((re) => re.test(l))))) return null;
  return !Number.isFinite(lastOwnerMs) || nowMs - lastOwnerMs >= NUDGE_PUSH_AFTER_MINUTES * 60 * 1000 ? 'push' : 'silent';
}

module.exports = {
  OWNER_HANDLING_MINUTES, DEAL_LOOKBACK_DAYS, HANDLING_CONTEXT_LINE, DEAL_CONTEXT_LINE, handlingGuard, ownerDealIn, dealGuard, repeatsHost,
  quietPlan, leftToHost, leftToHostLines, heldNudgeAction, NUDGE_PUSH_AFTER_MINUTES,
};
