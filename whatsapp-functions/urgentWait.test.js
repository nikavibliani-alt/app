'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('./urgentWait');
const { parseAiReply, findReasoningLeak, findForbiddenCode, deliverReply } = require('./replyDelivery');
const { SEED, renderSystemPrompt } = require('./knowledge/knowledgeBase');

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 12, 8, 0);
const BAG = SEED.policies.bagStorage;
const wait = (over = {}) => ({ kind: 'LOCKOUT', openedAtMs: T0, lastAlertAtMs: T0, lastTextAtMs: T0, ...over });
const run = (raw, { w = wait(), at = 10, guestText = 'hello?', sent = [W.FIRST_REPLIES.en[0]], ctx = {} } = {}) => W.applyWait(parseAiReply(raw), {
  wait: w, nowMs: T0 + at * MIN, guestText, assistantTexts: sent, ctx: { property: 'Shartava', arrivalDay: false, guestTexts: [guestText], ...ctx },
});
const allTexts = (lang) => [...W.FIRST_REPLIES[lang], W.ALSO_TOLD[lang], W.BAG_INTRO[lang], W.DOOR_UPDATE[lang], ...W.UPDATES[lang], W.CAUSE_REPLY[lang], W.PASSED_ON[lang]];

test('the wait texts: owner wording first, no speed promise, no "!", no dash, no code, no leak, no sentence used twice', () => {
  assert.equal(W.FIRST_REPLIES.en[0], "I'm sorry about this. I've let the host know and they'll get back to you as soon as they can.");
  for (const lang of ['en', 'ka']) {
    const sentences = allTexts(lang).flatMap(W.sentencesOf);
    assert.equal(new Set(sentences.map((s) => s.toLowerCase())).size, sentences.length, `${lang}: every sentence is different`);
    for (const t of allTexts(lang)) {
      assert.doesNotMatch(t, W.SPEED_RE, t);
      assert.doesNotMatch(t, /[!—–]/, t);
      assert.equal(findReasoningLeak(t), null, t);
      assert.equal(findForbiddenCode(t), false, t);
      if (lang === 'ka') assert.doesNotMatch(t, /[A-Za-z]/, t);
    }
  }
});

test('openWait: open until the host writes in the chat, over after 3 quiet hours; an angry guest opens none', () => {
  assert.equal(W.openWait({ wait: wait() }, NaN, T0 + 30 * MIN)?.kind, 'LOCKOUT');
  assert.ok(W.openWait({ wait: wait() }, T0 - MIN, T0 + 30 * MIN), 'a Host message from before the alert does not close it');
  assert.equal(W.openWait({ wait: wait() }, T0 + MIN, T0 + 30 * MIN), null);
  assert.equal(W.openWait({ wait: wait() }, NaN, T0 + 181 * MIN), null);
  assert.equal(W.openWait({ repeat: {} }, NaN, T0), null);
  assert.equal(W.openWait(undefined, NaN, T0), null);
  assert.deepEqual(W.waitContextLines(null, T0), []);
  assert.match(W.waitContextLines(wait(), T0 + 12 * MIN)[0], /URGENT ALERT IS OPEN: the host was alerted 12 minutes ago \(the guest cannot get in\)/);
  assert.doesNotMatch(renderSystemPrompt(SEED), /WAIT_UPDATE/, 'the model only hears of the tag while an alert is open');
});

test('first urgent reply: the fixed text, whatever the model wrote', async (t) => {
  for (const kind of ['LOCKOUT', 'ISSUE', 'WAITING']) {
    const r = run(`It looks like the code isn't active yet, the host needs to unlock it. I am alerting them right away. [ESCALATE] [URGENT:${kind}]`, { w: null, sent: [] });
    assert.equal(r.plan.text, W.FIRST_REPLIES.en[0]);
    assert.equal(r.plan.urgent, kind);
    assert.equal(r.waitText, true);
  }
  await t.test('a second wait in the same chat gets other words', () => {
    assert.equal(run('x [ESCALATE] [URGENT:LOCKOUT]', { w: null }).plan.text, W.FIRST_REPLIES.en[1]);
  });
  await t.test('Georgian', () => {
    assert.equal(run('ბოდიში, მალე მოგწერთ. [ESCALATE] [URGENT:LOCKOUT]', { w: null, sent: [] }).plan.text, W.FIRST_REPLIES.ka[0]);
  });
  await t.test('an English message gets the English text even when the model answered in Georgian', () => {
    const ka = `${W.FIRST_REPLIES.ka[0]} [ESCALATE] [URGENT:LOCKOUT]`;
    assert.equal(run(ka, { w: null, sent: [], guestText: 'The door code does not work, we are outside' }).plan.text, W.FIRST_REPLIES.en[0]);
    assert.equal(run(ka, { w: null, sent: [], guestText: 'kodi ar mushaobs, kartan vdgavart' }).plan.text, W.FIRST_REPLIES.ka[0], 'Georgian in Latin letters');
  });
  await t.test('a leaking draft does not stop it: the text is ours', () => {
    const p = { ...parseAiReply('Wait, the guest is asking. [URGENT:LOCKOUT]'), leak: 'self-correction' };
    const r = W.applyWait(p, { wait: null, nowMs: T0, guestText: 'x' });
    assert.equal(r.plan.text, W.FIRST_REPLIES.en[0]);
    assert.equal(r.plan.leak, undefined);
  });
  await t.test('new booking at the door: the sign-out instruction, then that the host knows', () => {
    const so = W.SIGN_OUT_REPLY.en;
    const r = run(`${so} [ESCALATE] [URGENT:LOCKOUT]`, { w: null, sent: [] });
    assert.equal(r.plan.text, `${so}\n\n${W.ALSO_TOLD.en}`);
    assert.equal(r.plan.urgent, 'LOCKOUT');
    const later = run(`${so} [ESCALATE] [URGENT:LOCKOUT]`);
    assert.equal(later.plan.text, so, 'also when the alert is already open, without a second alert');
    assert.equal(later.plan.urgent, null);
  });
  await t.test('sign-out instruction without the urgent tag: the host is alerted anyway when the guest said they cannot get in', () => {
    const said = (guestTexts) => run(W.SIGN_OUT_REPLY.en, { w: null, sent: [], ctx: { guestTexts } });
    const r = said(['[image]', 'But I still cant check in', 'Hello I have marked checked out']);
    assert.equal(r.plan.urgent, 'LOCKOUT');
    assert.equal(r.waitText, true);
    assert.equal(r.plan.text, `${W.SIGN_OUT_REPLY.en}\n\n${W.ALSO_TOLD.en}`);
    assert.equal(said(['I am not able to fill form', 'So I dont know where to go']).plan.urgent, null, 'only the form: no alert');
    assert.equal(said(['x', ...Array(10).fill('thanks'), 'we are outside']).plan.urgent, null, 'long ago');
  });
  await t.test('a Georgian guest gets it in Georgian even when the model wrote English, also with no alert', () => {
    assert.equal(run(W.SIGN_OUT_REPLY.en, { w: null, sent: [], guestText: '[image]\nახალი ჯავშანი მაქვს' }).plan.text, W.SIGN_OUT_REPLY.ka);
    assert.equal(run(W.SIGN_OUT_REPLY.en, { w: null, sent: [], guestText: 'I have a new booking' }).plan.text, W.SIGN_OUT_REPLY.en);
    assert.equal(run('The Sign out button is at the top right.', { w: null, sent: [] }).plan.text, 'The Sign out button is at the top right.', 'other answers untouched');
  });
  await t.test('the night contact number stays', () => {
    const r = run('x If this is urgent please call the night contact number: +995555000111 [ESCALATE] [URGENT:LOCKOUT]', { w: null, sent: [] });
    assert.match(r.plan.text, /call the night contact number: \+995555000111$/);
  });
  await t.test('a different urgent problem during a wait is a new one', () => {
    const r = run('Water everywhere. [ESCALATE] [URGENT:ISSUE]');
    assert.equal(r.plan.urgent, 'ISSUE');
    assert.equal(r.plan.text, W.FIRST_REPLIES.en[1]);
  });
  await t.test('an angry guest still gets nothing', () => {
    const r = run('[URGENT:ANGRY]');
    assert.equal(r.plan.angry, true);
    assert.equal(r.plan.text, '');
  });
});

test('nudges: at most one update every 20 minutes, never the same sentence, each one alerts the host', async (t) => {
  await t.test('sooner: kept for later, nothing sent, no alert', () => {
    for (const raw of ['[WAIT_UPDATE:EN]', "Sorry, they'll message you shortly. [ESCALATE] [URGENT:LOCKOUT]", 'x [URGENT:WAITING]']) {
      const r = run(raw, { at: 19 });
      assert.equal(r.action, 'defer');
      assert.equal(r.dueMs, T0 + 20 * MIN);
      assert.equal(r.plan.text, '');
      assert.equal(r.plan.urgent, null);
    }
  });
  await t.test('after 20, 40, 60, 80 minutes: four different updates; then nothing new to the guest but the host is still alerted', () => {
    const sent = [W.FIRST_REPLIES.en[0]];
    let w = wait();
    const texts = [];
    for (let at = 20; at <= 100; at += 20) {
      const r = run('[WAIT_UPDATE:EN]', { w, at, sent });
      assert.equal(r.action, 'send');
      assert.equal(r.plan.urgent, 'LOCKOUT');
      texts.push(r.plan.text);
      if (r.plan.text) sent.push(r.plan.text);
      w = W.nextWait(w, r.plan.urgent, { nowMs: T0 + at * MIN, textSent: true });
      assert.equal(w.openedAtMs, T0);
    }
    assert.deepEqual(texts, [W.DOOR_UPDATE.en, ...W.UPDATES.en, '']);
  });
  await t.test('a guest inside who waits for someone is not told about the door', () => {
    assert.equal(run('[WAIT_UPDATE:KA]', { w: wait({ kind: 'WAITING' }), at: 21, sent: [] }).plan.text, W.UPDATES.ka[0]);
  });
});

test('bag storage: offered once to a Shartava guest with luggage, with the photos', () => {
  const r = run('[WAIT_UPDATE:EN]', { at: 20, guestText: 'we are downstairs with our suitcases' });
  assert.equal(r.plan.videoId, BAG.mediaId);
  assert.equal(r.plan.text, `${W.BAG_INTRO.en} ${BAG.reply.en}`);
  assert.equal(run('[WAIT_UPDATE:EN]', { at: 20, ctx: { arrivalDay: true } }).plan.videoId, BAG.mediaId, 'arrival day');
  assert.equal(run('[WAIT_UPDATE:EN]', { at: 20 }).plan.videoId, null, 'no luggage known');
  assert.equal(run('[WAIT_UPDATE:EN]', { at: 20, guestText: 'our bags', sent: [`${BAG.reply.en}\n[VIDEO_SENT:${BAG.mediaId}]`] }).plan.videoId, null, 'already sent');
  assert.equal(run('[WAIT_UPDATE:EN]', { at: 20, guestText: 'our bags', ctx: { property: null } }).plan.videoId, null, 'property unknown');
  assert.equal(run('[WAIT_UPDATE:EN]', { at: 20, guestText: 'our bags', w: wait({ kind: 'ISSUE' }) }).plan.videoId, null, 'flooding');
});

test('the model\'s notes about which case it is never reach the guest', () => {
  for (const t of ["This is a new question, so I'll answer it. The nearest parking is under Carrefour.", 'This is a new question the prompt answers, so I answer it normally.']) assert.ok(findReasoningLeak(t), t);
  assert.equal(findReasoningLeak('The nearest parking is under Carrefour, 15 GEL per day.'), null);
});

test('other answers during a wait: no speed promises, no reasons, nothing said before', () => {
  assert.equal(run('Your WiFi network is "Test Net" and the password is "example-9".').plan.text, 'Your WiFi network is "Test Net" and the password is "example-9".');
  assert.equal(run('Yes, there is paid parking next door. Daily rate is 15 GEL.').plan.text, 'Yes, there is paid parking next door. Daily rate is 15 GEL.');
  assert.equal(run("Yes, it's the old booking.").plan.text, W.CAUSE_REPLY.en);
  assert.equal(run('The nearest parking is under Carrefour. The host will write to you shortly.').plan.text, 'The nearest parking is under Carrefour.');
  assert.equal(run("That sounds right. Once you've checked out, the form should work.").plan.text, "Once you've checked out, the form should work.");
  assert.equal(run("It looks like the code isn't active yet.").plan.text, W.CAUSE_REPLY.en);
  assert.equal(run('Let me check on that and get back to you shortly. [ESCALATE]').plan.text, W.PASSED_ON.en);
  const again = run('Let me check on that and get back to you shortly. [ESCALATE]', { sent: [W.PASSED_ON.en] });
  assert.equal(again.plan.text, '');
  assert.equal(again.plan.escalate, true, 'the host still gets it');
  assert.equal(run(W.CAUSE_REPLY.en, { sent: [W.CAUSE_REPLY.en] }).action, 'defer', 'said before: counts as a nudge');
});

test('no open wait and no urgent tag: the reply is untouched', () => {
  const plan = parseAiReply('Let me check on that and get back to you shortly. [ESCALATE]');
  const r = W.applyWait(plan, { wait: null, nowMs: T0, guestText: 'x', assistantTexts: [plan.text] });
  assert.equal(r.plan, plan);
  const claims = run(`Your stay has ended, so I can't tell. ${W.CAUSE_REPLY.en}`, { w: null });
  assert.equal(claims.plan.text, W.CAUSE_REPLY.en);
  assert.equal(claims.plan.escalate, true, '"the host will check it" always alerts the host');
  const stray = run('[WAIT_UPDATE:EN]', { w: null });
  assert.equal(stray.plan.text, '');
  assert.equal(stray.plan.escalate, true, 'a stray tag alerts the owner instead of losing the guest');
});

test('an update with nothing new to say alerts the host once and sends nothing', async () => {
  const sent = [...W.UPDATES.en, W.DOOR_UPDATE.en];
  const r = run('[WAIT_UPDATE:EN]', { at: 25, sent });
  const calls = [];
  const out = await deliverReply(r.plan, { guestText: 'hello?', mode: 'available' }, {
    log: { log() {}, warn() {}, error() {} }, humanize: async () => {}, preSendCheck: async () => 'send',
    sendText: async () => { calls.push('text'); return { ok: true }; }, storeAssistant: async () => {}, writeAlert: async () => {},
    notifyOwner: async (issue, o) => { calls.push(o.push); }, notifyOwnerThrottled: async () => {}, finishPending: async () => {},
  });
  assert.equal(out.outcome, 'escalated_only');
  assert.deepEqual(calls, ['lockout']);
});

test('repeated urgent push: every 5 minutes for one hour, until opened, answered or replaced', () => {
  const payload = { title: 'URGENT: Shartava 6-2 locked out', body: 'Test Guest: the code does not work', url: '/checkin-admin', tag: 'x', ack: 'https://f.test/alert-seen?t=1' };
  const rep = W.newRepeat({ id: 'A', ackToken: 't', payload, nowMs: T0 });
  const at = (n, over = {}, r = rep) => W.repeatDecision({ repeat: r, id: 'A', n, latestOwnerMs: NaN, nowMs: T0 + n * 5 * MIN, ...over });
  let pushes = 0;
  for (let n = 1; ; n += 1) { const d = at(n, {}, { ...rep, count: n - 1 }); if (!d.push) break; pushes += 1; if (d.last) break; }
  assert.equal(pushes, 12);
  assert.equal(at(3, {}, { ...rep, seenAtMs: T0 + 11 * MIN }).reason, 'the alert was opened');
  assert.equal(at(3, { latestOwnerMs: T0 + 11 * MIN }).reason, 'the host replied');
  assert.equal(at(3, { latestOwnerMs: T0 - MIN }).push, true);
  assert.equal(at(3, { id: 'OLD' }).reason, 'replaced by a newer alert');
  assert.equal(at(3, {}, { ...rep, count: 3 }).reason, 'already sent');
  assert.equal(at(3, { nowMs: T0 + 90 * MIN }).reason, 'one hour is over');
  assert.equal(at(3, {}, null).push, false);
  const p = W.repeatPayload(rep, 3);
  assert.equal(p.title, payload.title);
  assert.equal(p.body, 'No answer for 15 min. Test Guest: the code does not work');
  assert.equal(p.ack, payload.ack);
});

test('the prompt says the same: first reply, cause reply, and no old speed promises in the urgent scenarios', () => {
  const p = renderSystemPrompt(SEED);
  for (const t of [W.FIRST_REPLIES.en[0], W.FIRST_REPLIES.ka[0], W.SIGN_OUT_REPLY.en, W.SIGN_OUT_REPLY.ka, W.CAUSE_REPLY.en, W.PASSED_ON.en, W.PASSED_ON.ka]) assert.ok(p.includes(t), t);
  for (const line of p.split('\n').filter((l) => /\[URGENT:(LOCKOUT|ISSUE|WAITING)\]/.test(l) && /Reply/.test(l))) assert.doesNotMatch(line, /shortly|მალე/, line.slice(0, 120));
});
