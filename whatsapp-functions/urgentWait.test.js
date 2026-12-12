'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('./urgentWait');
const { parseAiReply, findReasoningLeak, findForbiddenCode, deliverReply } = require('./replyDelivery');
const { buildModeContext } = require('./botModes');
const { SEED, renderSystemPrompt } = require('./knowledge/knowledgeBase');

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 12, 8, 0);
const BAG = SEED.policies.bagStorage;
const steps = (...given) => ({ kind: 'LOCKOUT', openedAtMs: T0, lastAlertAtMs: T0, lastTextAtMs: T0, steps: given, handedAtMs: null, updates: 0 });
const handed = (over = {}) => ({ ...steps('CODE'), handedAtMs: T0, ...over });
const run = (raw, { w = null, at = 5, guestText = 'it still does not work', said = [], ctx = {} } = {}) => W.applyWait(parseAiReply(raw), {
  wait: w, nowMs: T0 + at * MIN, guestText, assistantTexts: said, ctx: { property: 'Shartava', arrivalDay: false, guestTexts: [guestText], ...ctx },
});

/** Plays a whole chat: [minute, guest text, model tags] -> what the guest and the host get. */
function chat(turns, { ctx = {} } = {}) {
  let w = null; const said = []; const guestTexts = []; const out = [];
  for (const [at, guestText, raw] of turns) {
    guestTexts.unshift(guestText);
    const r = W.applyWait(parseAiReply(raw), { wait: w, nowMs: T0 + at * MIN, guestText, assistantTexts: said, ctx: { property: 'Shartava', guestTexts: [...guestTexts], ...ctx } });
    if (r.plan.text) said.push(r.plan.text);
    if (r.wait !== undefined) w = r.wait;
    out.push({ text: r.plan.text, action: r.action, alert: r.plan.urgent ? (r.plan.pushOnly ? 'push' : 'whatsapp+push') : null, solved: !!r.solved, photos: r.plan.videoId });
  }
  return out;
}
const LINES = (lang) => [W.STEP_INTRO[lang], ...Object.values(W.STEPS).map((s) => s[lang]), W.HANDOVER[lang], W.WHO_REPLY[lang], ...W.UPDATES[lang], W.SOLVED_REPLY[lang]];

test('the texts: owner wording, short, no "!", no dash, no code, no leak, no sentence twice; steps never mention the host', () => {
  assert.equal(W.HANDOVER.en, "I'm Maxela's AI assistant. I couldn't solve this from here, so I've passed it to the host, who will write to you here as soon as possible.");
  assert.equal(W.WHO_REPLY.en, "This is Maxela's AI assistant, I help answer messages. The host will write to you here.");
  assert.equal(W.UPDATES.en.length, 3);
  for (const lang of ['en', 'ka']) {
    const sentences = LINES(lang).flatMap(W.sentencesOf).map((s) => s.toLowerCase());
    assert.equal(new Set(sentences).size, sentences.length, lang);
    for (const t of LINES(lang)) {
      assert.doesNotMatch(t, /[!—–]/, t);
      assert.doesNotMatch(t, /shortly|right away|მალე|ახლავე/, t);
      assert.equal(findReasoningLeak(t), null, t);
      assert.equal(findForbiddenCode(t), false, t);
    }
    for (const t of [W.STEP_INTRO[lang], ...Object.values(W.STEPS).map((s) => s[lang])]) assert.doesNotMatch(t, /host|team|owner|მასპინძ|გუნდ/i, t);
  }
});

test('a guest who cannot get in: step, step, one handover, at most 3 updates', () => {
  const out = chat([
    [0, 'We are outside and the page shows no code', '[URGENT:LOCKOUT] [STEP:REFRESH]'],
    [3, 'nothing changed', '[STEP:ARRIVAL]'],
    [6, 'still no', '[STEP:CODE]'],
    [10, 'hello', '[WAIT_UPDATE]'],
    [26, 'hello', '[WAIT_UPDATE]'], [46, 'hello', '[WAIT_UPDATE]'], [66, 'hello', '[WAIT_UPDATE]'], [86, 'hello', '[WAIT_UPDATE]'],
  ]);
  assert.deepEqual(out.map((o) => o.text), [
    `${W.STEP_INTRO.en} ${W.STEPS.REFRESH.en}`, W.STEPS.ARRIVAL.en, W.HANDOVER.en, '', ...W.UPDATES.en, '',
  ]);
  assert.deepEqual(out.map((o) => o.alert), ['whatsapp+push', null, 'push', null, 'push', 'push', 'push', 'push'], 'WhatsApp only for the first alert');
  assert.equal(out[3].action, 'defer', 'a nudge after 4 minutes waits for the 20');
});

test('steps', async (t) => {
  await t.test('the same step is never given twice, then comes the handover', () => {
    assert.equal(run('[STEP:REFRESH]', { w: steps('REFRESH'), said: [W.STEPS.REFRESH.en] }).plan.text, W.HANDOVER.en);
    assert.equal(run('[URGENT:LOCKOUT] [STEP:SIGNIN]', { said: [W.STEPS.SIGNIN.en] }).plan.text, W.HANDOVER.en, 'given before the alert');
  });
  await t.test('no step fits: the handover at once, with the first alert', () => {
    for (const raw of ['[URGENT:LOCKOUT] [STEP:NONE]', '[URGENT:ISSUE]', '[URGENT:WAITING]']) {
      const r = run(raw);
      assert.equal(r.plan.text, W.HANDOVER.en);
      assert.ok(r.plan.urgent && !r.plan.pushOnly);
      assert.ok(r.wait.handedAtMs);
    }
  });
  await t.test('"type the code" is not given to a guest who has no code', () => {
    assert.equal(run('[STEP:CODE]', { w: steps('REFRESH'), guestText: 'Ok but it still does not show' }).plan.text, W.HANDOVER.en);
    assert.equal(run('[STEP:CODE]', { w: steps('REFRESH'), guestText: 'the lock does not react' }).plan.text, W.STEPS.CODE.en);
  });
  await t.test('whatever else the model wrote is not sent', () => {
    assert.equal(run("It looks like the code isn't active yet, the host must unlock it. [URGENT:LOCKOUT] [STEP:REFRESH]").plan.text, `${W.STEP_INTRO.en} ${W.STEPS.REFRESH.en}`);
  });
  await t.test('new booking, page shows the old one: the sign-in step; an alert when the guest said they cannot get in', () => {
    const r = run('[STEP:SIGNIN]', { guestText: 'I have a new booking' });
    assert.equal(r.plan.text, W.STEPS.SIGNIN.en);
    assert.equal(r.plan.urgent, null);
    const stuck = run('[STEP:SIGNIN]', { guestText: '[image]', ctx: { guestTexts: ['[image]', 'But I still cant check in'] } });
    assert.equal(stuck.plan.urgent, 'LOCKOUT');
    assert.equal(stuck.plan.text, `${W.STEP_INTRO.en} ${W.STEPS.SIGNIN.en}`);
  });
  await t.test('"ok please", "I will try": nothing sent, nothing changes', () => {
    for (const guestText of ['Ok please', 'Yes please', 'ok I will try', 'one moment']) {
      const r = run('[STEP:ARRIVAL]', { w: steps('REFRESH'), guestText });
      assert.equal(r.plan.silent, true, guestText);
      assert.equal(r.wait, undefined);
    }
    assert.equal(run('[STEP:ARRIVAL]', { w: steps('REFRESH'), guestText: 'Please' }).plan.text, W.STEPS.ARRIVAL.en, '"please" alone is a nudge');
  });
  await t.test('it works: a short wish, the wait and the repeats end', () => {
    const r = run('[SOLVED]', { w: steps('CODE'), guestText: 'ok it opened, thanks' });
    assert.equal(r.plan.text, W.SOLVED_REPLY.en);
    assert.equal(r.wait, null);
    assert.equal(r.solved, true);
    assert.equal(r.plan.urgent, null);
  });
  await t.test('before the handover, an answer never mentions the host', () => {
    assert.equal(run('The nearest parking is under Carrefour. The host will write to you.', { w: steps('REFRESH') }).plan.text, 'The nearest parking is under Carrefour.');
  });
});

test('early arrival, new booking, no form: decided in code', async (t) => {
  const early = { checkinOpen: 'no', formFilled: true };
  const lockout = '[URGENT:LOCKOUT] [STEP:REFRESH]';
  await t.test('before 15:00 and nobody said the room is ready: never urgent', () => {
    const r = run(lockout, { guestText: 'we are at the building, the page shows a countdown', ctx: early });
    assert.equal(r.plan.text, W.EARLY_REPLY.en);
    assert.deepEqual([r.plan.urgent, r.plan.escalate, r.wait], [null, false, undefined]);
  });
  await t.test('the host said they can come in: a lockout at any hour', () => {
    for (const host of ['You can move now. I will unlock', 'room is ready', 'მზად არის']) assert.equal(run(lockout, { ctx: { ...early, hostTexts: [host] } }).plan.urgent, 'LOCKOUT', host);
    assert.equal(run(lockout, { ctx: { ...early, hostTexts: ['Cleaner is not at the place'] } }).plan.urgent, null);
  });
  await t.test('check-in is open or not known: a lockout', () => {
    for (const checkinOpen of ['yes', 'unknown']) assert.equal(run(lockout, { ctx: { checkinOpen } }).plan.urgent, 'LOCKOUT');
  });
  await t.test('a new booking alone is not urgent, even when the model says so', () => {
    assert.equal(run('[STEP:SIGNIN] [URGENT:LOCKOUT]', { guestText: 'I have a new booking' }).plan.urgent, null);
    assert.equal(run('[STEP:SIGNIN]', { guestText: 'I have a new booking, we are outside' }).plan.urgent, 'LOCKOUT');
  });
  await t.test('a screenshot and "I have a new booking", but the model only wrote "let me check": the sign-in step', () => {
    const r = run('შევამოწმებ და მალე მოგწერთ. [ESCALATE]', { guestText: '[image]\nახალი ჯავშანი მაქვს' });
    assert.equal(r.plan.text, W.STEPS.SIGNIN.ka);
    assert.equal(r.plan.escalate, false);
  });
  await t.test('"how do we get in?" without the form: fill in the form, not urgent', () => {
    const r = run('[URGENT:LOCKOUT] [STEP:ARRIVAL]', { guestText: 'we are outside the building, how do we get in?', ctx: { formFilled: false } });
    assert.equal(r.plan.text, W.STEPS.FORM.en);
    assert.equal(r.plan.urgent, null);
  });
});

test('who are you', async (t) => {
  await t.test('asked on its own while solving: the answer once, the steps go on', () => {
    const out = chat([
      [0, 'We are outside, no code', '[URGENT:LOCKOUT] [STEP:REFRESH]'],
      [3, 'Are you the host?', '[WHO] [STEP:NONE]'],
      [6, 'still nothing here', '[STEP:ARRIVAL]'],
      [9, 'no', '[STEP:NONE]'],
    ]);
    assert.deepEqual(out.map((o) => o.text), [`${W.STEP_INTRO.en} ${W.STEPS.REFRESH.en}`, W.WHO_REPLY.en, W.STEPS.ARRIVAL.en, W.sentencesOf(W.HANDOVER.en)[1]], '"AI assistant" is not said a second time');
  });
  await t.test('asked together with "it does not work": one message', () => {
    const r = run('[WHO] [STEP:NONE]', { w: steps('REFRESH', 'ARRIVAL'), guestText: 'Are you a bot? The code still does not work at all' });
    assert.equal(r.plan.text, `${W.sentencesOf(W.WHO_REPLY.en)[0]} ${W.sentencesOf(W.HANDOVER.en)[1]}`);
  });
  await t.test('in a normal chat: the answer, an alert (the host will write), then the rest', () => {
    const r = run(`${W.WHO_REPLY.en} The nearest parking is under Carrefour. [ESCALATE]`, { guestText: 'Is there parking? And who are you?' });
    assert.equal(r.plan.text, `${W.WHO_REPLY.en}\n\nThe nearest parking is under Carrefour.`);
    assert.equal(r.plan.escalate, true);
    assert.equal(run('Hi, how can I help you?', { guestText: 'are you a robot', said: [] }).plan.text.startsWith(W.WHO_REPLY.en), true, 'also when the model dodged it');
  });
  await t.test('what counts as the question', () => {
    for (const q of ['Are u not the host', 'are you the host?', 'Who are you?', 'who is this', 'Are you a bot?', 'am I talking to a robot', 'is this a real person', 'თქვენ მასპინძელი ხართ?', 'ვინ ხართ?', 'ბოტი ხართ?', 'вы бот?']) assert.ok(W.asksWho(q), q);
    for (const q of ['Can you tell the host?', 'is the host coming?', 'who will clean the room?', 'Are you there?', 'is there a person who can help', 'where is the host']) assert.ok(!W.asksWho(q), q);
  });
});

test('after the handover', async (t) => {
  await t.test('bag storage comes with the first update for a guest with luggage, once', () => {
    const r = run('[WAIT_UPDATE]', { w: handed(), at: 21, guestText: 'we are here with our suitcases' });
    assert.equal(r.plan.text, `${W.UPDATES.en[0]}\n\n${BAG.reply.en}`);
    assert.equal(r.plan.videoId, BAG.mediaId);
    assert.equal(run('[WAIT_UPDATE]', { w: handed(), at: 21, guestText: 'our bags', ctx: { stayTexts: [BAG.reply.en] } }).plan.videoId, null);
    assert.equal(run('[WAIT_UPDATE]', { w: handed(), at: 21, guestText: 'our bags', ctx: { property: null } }).plan.videoId, null);
  });
  await t.test('a request is passed on, a reason is never given', () => {
    assert.equal(run('Let me check on that and get back to you shortly. [ESCALATE]', { w: handed() }).plan.text, W.PASSED_ON.en);
    assert.equal(run("That sounds right, it's because you didn't check out.", { w: handed() }).action, 'defer');
    assert.equal(run('Yes, there is paid parking next door.', { w: handed() }).plan.text, 'Yes, there is paid parking next door.');
  });
  await t.test('a new wait in the same chat: an unused step, then the next update, the handover is not repeated', () => {
    const said = [W.STEPS.SIGNIN.en, W.HANDOVER.en, W.UPDATES.en[0]];
    const r = run('[URGENT:LOCKOUT] [STEP:REFRESH]', { said });
    assert.match(r.plan.text, /Please refresh the check-in page/);
    assert.equal(run('[STEP:NONE]', { w: r.wait, said: [...said, r.plan.text] }).plan.text, W.UPDATES.en[1]);
  });
  await t.test('flooding during a lockout is a new problem with its own WhatsApp alert', () => {
    const r = run('[URGENT:ISSUE]', { w: steps('REFRESH') });
    assert.equal(r.plan.urgent, 'ISSUE');
    assert.equal(!!r.plan.pushOnly, false);
  });
  await t.test('an angry guest still gets nothing', () => assert.equal(run('[URGENT:ANGRY]', { w: handed() }).plan.angry, true));
});

test('the reply language is the guest\'s', () => {
  const ka = (guestText, raw = '[URGENT:LOCKOUT] [STEP:REFRESH]', ctx = {}) => run(raw, { guestText, ctx }).plan.text.includes(W.STEPS.REFRESH.ka);
  assert.equal(ka('კართან ვართ და კოდი არ ჩანს'), true);
  assert.equal(ka('The door code does not show, we are outside', '[URGENT:LOCKOUT] [STEP:REFRESH] [KA]'), false);
  assert.equal(ka('kodi ar chans, kartan vdgavart', '[URGENT:LOCKOUT] [STEP:REFRESH] [KA]'), true, 'Georgian in Latin letters');
  assert.equal(ka('[image]', undefined, { guestTexts: ['[image]', 'კოდი სად არის'] }), true, 'a photo: the words before it');
});

test('openWait and the rules the model gets', () => {
  assert.ok(W.openWait({ wait: steps() }, T0 - MIN, T0 + 30 * MIN), 'a Host message from before the alert does not close it');
  assert.equal(W.openWait({ wait: steps() }, T0 + MIN, T0 + 30 * MIN), null, 'the host wrote');
  assert.equal(W.openWait({ wait: steps() }, NaN, T0 + 181 * MIN), null);
  assert.equal(W.openWait({ wait: null }, NaN, T0), null);
  assert.deepEqual(W.waitContextLines(null, T0), []);
  const [solving] = W.waitContextLines(steps('REFRESH'), T0);
  assert.match(solving, /never mention the host/);
  assert.match(solving, /Steps already given: REFRESH\./);
  assert.doesNotMatch(solving, /\[STEP:REFRESH\]|WAIT_UPDATE/);
  assert.match(W.waitContextLines(handed(), T0)[0], /\[WAIT_UPDATE\]/);
  assert.doesNotMatch(renderSystemPrompt(SEED), /WAIT_UPDATE|\[SOLVED\]/, 'those tags exist only while a problem is open');
});

test('no open wait, nothing urgent: the reply is untouched; a stray tag reaches the owner', () => {
  const plan = parseAiReply('Let me check on that and get back to you shortly. [ESCALATE]');
  assert.equal(W.applyWait(plan, { wait: null, nowMs: T0, guestText: 'x', assistantTexts: [plan.text] }).plan, plan);
  assert.equal(run('[WAIT_UPDATE]').plan.escalate, true);
});

test('a push-only alert goes out without WhatsApp, the first one with it', async () => {
  const send = async (plan) => {
    const calls = [];
    const { outcome } = await deliverReply(plan, { guestText: 'hello?', mode: 'available' }, {
      log: { log() {}, warn() {}, error() {} }, humanize: async () => {}, preSendCheck: async () => 'send', sendVideo: async () => ({ ok: true }),
      sendText: async () => { calls.push('text'); return { ok: true }; }, storeAssistant: async () => {}, writeAlert: async () => {},
      notifyOwner: async (issue, o) => { calls.push(o); }, notifyOwnerThrottled: async () => {}, finishPending: async () => {},
    });
    return [outcome, ...calls];
  };
  assert.deepEqual(await send(run('[URGENT:LOCKOUT] [STEP:REFRESH]').plan), ['sent', { push: 'lockout' }, 'text']);
  assert.deepEqual(await send(run('[WAIT_UPDATE]', { w: handed(), at: 21 }).plan), ['sent', { push: 'lockout', pushOnly: true }, 'text']);
  assert.deepEqual(await send(run('[WAIT_UPDATE]', { w: handed({ updates: 3 }), at: 21 }).plan), ['escalated_only', { push: 'lockout', pushOnly: true }], 'after 3 updates only the phone rings');
});

test('repeated urgent push: every 5 minutes for one hour, until opened, answered or replaced', () => {
  const payload = { title: 'URGENT: Shartava 6-2 locked out', body: 'Test Guest: the code does not work', url: '/checkin-admin', tag: 'x', ack: 'https://f.test/alert-seen?t=1' };
  const rep = W.newRepeat({ id: 'A', ackToken: 't', payload, nowMs: T0 });
  const at = (n, over = {}, r = rep) => W.repeatDecision({ repeat: r, id: 'A', n, latestOwnerMs: NaN, nowMs: T0 + n * 5 * MIN, ...over });
  let pushes = 0;
  for (let n = 1; ; n += 1) { const d = at(n, {}, { ...rep, count: n - 1 }); if (!d.push) break; pushes += 1; if (d.last) break; }
  assert.equal(pushes, 12);
  assert.equal(at(3, {}, { ...rep, seenAtMs: T0 + 11 * MIN }).push, false);
  assert.equal(at(3, { latestOwnerMs: T0 + 11 * MIN }).reason, 'the host replied');
  assert.equal(at(3, { latestOwnerMs: T0 - MIN }).push, true);
  assert.equal(at(3, { id: 'OLD' }).reason, 'replaced by a newer alert');
  assert.equal(at(3, {}, { ...rep, count: 3 }).reason, 'already sent');
  assert.equal(at(3, { nowMs: T0 + 90 * MIN }).reason, 'one hour is over');
  assert.equal(at(3, {}, null).push, false);
  assert.equal(W.repeatPayload(rep, 3).body, 'No answer for 15 min. Test Guest: the code does not work');
});

test('the prompt and the code say the same', () => {
  const p = renderSystemPrompt(SEED);
  for (const t of [W.WHO_REPLY.en, W.WHO_REPLY.ka, W.PASSED_ON.en, W.PASSED_ON.ka]) assert.ok(p.includes(t), t);
  for (const id of Object.keys(W.STEPS).filter((k) => k !== 'FORM')) assert.ok(p.includes(`[STEP:${id}]`), id);
  for (const line of p.split('\n').filter((l) => /\[URGENT:(LOCKOUT|ISSUE|WAITING)\]/.test(l))) assert.doesNotMatch(line, /shortly\. \[|let the host know/, line.slice(0, 120));
  assert.doesNotMatch(buildModeContext('available', ''), /never be told they are talking to a bot/);
});

test('the model\'s notes about which case it is never reach the guest', () => {
  for (const t of ["This is a new question, so I'll answer it. The nearest parking is under Carrefour.", 'This is a new question the prompt answers, so I answer it normally.']) assert.ok(findReasoningLeak(t), t);
  assert.equal(findReasoningLeak('The nearest parking is under Carrefour, 15 GEL per day.'), null);
});
