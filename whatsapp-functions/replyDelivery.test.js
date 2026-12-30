'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAiReply, interpretMetaResponse, shouldNotifyNow, deliverReply, findForbiddenCode, SAFE_CODE_REPLY, dropGreetingPrefix } = require('./replyDelivery');

const WHO = { name: 'Anna Petrova', room: '6-2', guestText: 'I am locked out, the code does not work', mode: 'available' };

/** Fake deps that record every call in order. */
function fakeDeps({ decision = 'send', sendText = { ok: true, id: 'wamid.T' }, sendVideo = { ok: true, id: 'wamid.V' } } = {}) {
  const calls = [];
  const rec = (name) => async (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    names: () => calls.map((c) => c[0]),
    deps: {
      log: { warn: () => {}, error: () => {}, log: () => {} },
      humanize: rec('humanize'),
      preSendCheck: async () => { calls.push(['preSendCheck']); return decision; },
      sendVideo: async (id) => { calls.push(['sendVideo', id]); return sendVideo; },
      sendText: async (body) => { calls.push(['sendText', body]); return sendText; },
      storeAssistant: rec('storeAssistant'),
      writeAlert: rec('writeAlert'),
      notifyOwner: rec('notifyOwner'),
      notifyOwnerThrottled: rec('notifyOwnerThrottled'),
      finishPending: rec('finishPending'),
    },
  };
}

test('parseAiReply', async (t) => {
  await t.test('tag-only escalation leaves no text', () => {
    assert.deepEqual(parseAiReply('[ESCALATE]'), { text: '', videoId: null, escalate: true, urgent: null, angry: false, silent: false, step: null, solved: false, who: false, waitUpdate: false, georgian: false });
    assert.equal(parseAiReply('  [ESCALATE] [URGENT:LOCKOUT] ').text, '');
  });
  await t.test('video, text and urgent tags', () => {
    const p = parseAiReply('[VIDEO:975338858914982]\nWe do not have private parking! [ESCALATE] [URGENT:ISSUE]');
    assert.equal(p.videoId, '975338858914982');
    assert.equal(p.text, 'We do not have private parking.', 'tags removed, tone guard applied');
    assert.equal(p.escalate, true);
    assert.equal(p.urgent, 'ISSUE');
  });
  await t.test('angry and silent', () => {
    assert.equal(parseAiReply('[URGENT:ANGRY]').angry, true);
    assert.equal(parseAiReply('[URGENT:ANGRY]').text, '');
    assert.equal(parseAiReply('[SILENT]').silent, true);
  });
});

test('parseAiReply: the urgent tags are read and never sent', () => {
  const p = parseAiReply('[URGENT:LOCKOUT] [STEP:REFRESH] [KA]');
  assert.deepEqual([p.text, p.urgent, p.step, p.georgian, p.escalate], ['', 'LOCKOUT', 'REFRESH', true, true]);
  assert.equal(parseAiReply('[SOLVED]').solved, true);
  assert.equal(parseAiReply('[WHO] [STEP:NONE]').who, true);
  assert.equal(parseAiReply('[WAIT_UPDATE]').waitUpdate, true);
  assert.equal(parseAiReply('Check-in starts at 3pm.').step, null);
});

test('interpretMetaResponse', () => {
  assert.deepEqual(interpretMetaResponse({ messages: [{ id: 'wamid.X' }] }), { ok: true, id: 'wamid.X' });
  const r = interpretMetaResponse({ error: { code: 131047, message: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed' } } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 131047);
  assert.match(r.reason, /Meta error 131047: Re-engagement message \(More than 24 hours have passed\)/);
  assert.equal(interpretMetaResponse({}).ok, false);
  assert.equal(interpretMetaResponse(null).code, 'no_message_id');
});

test('shouldNotifyNow: one owner notification per error type per 30 minutes', () => {
  const W = 30 * 60 * 1000;
  assert.equal(shouldNotifyNow(NaN, 1e9, W), true, 'never notified before');
  assert.equal(shouldNotifyNow(1e9 - 10 * 60 * 1000, 1e9, W), false, '10 min ago: skip');
  assert.equal(shouldNotifyNow(1e9 - 31 * 60 * 1000, 1e9, W), true, '31 min ago: notify again');
});

test('normal reply: humanize, pre-send check, send, store, finish; no alerts', async () => {
  const f = fakeDeps();
  const r = await deliverReply(parseAiReply('Sure, the wifi is example-wifi-10'), WHO, f.deps);
  assert.equal(r.outcome, 'sent');
  assert.deepEqual(f.names(), ['humanize', 'preSendCheck', 'sendText', 'storeAssistant', 'finishPending']);
  assert.deepEqual(f.calls.find((c) => c[0] === 'storeAssistant'), ['storeAssistant', 'Sure, the wifi is example-wifi-10']);
});

test('empty reply after removing tags', async (t) => {
  await t.test('escalation: nothing sent to the guest, owner alerted', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply('[ESCALATE]'), WHO, f.deps);
    assert.equal(r.outcome, 'escalated_only');
    assert.ok(!f.names().includes('sendText'), 'no empty WhatsApp message');
    assert.ok(!f.names().includes('storeAssistant'));
    assert.deepEqual(f.calls.find((c) => c[0] === 'writeAlert')[1], { reason: 'escalation', urgency: false });
    assert.equal(f.calls.find((c) => c[0] === 'notifyOwner')[1], 'Guest needs help (mode available): I am locked out, the code does not work', 'issue only; the caller adds the guest name / room');
    assert.deepEqual(f.calls.find((c) => c[0] === 'notifyOwner')[2], { push: 'escalation', reason: 'Guest needs help' }, 'push next to the WhatsApp alert');
    assert.ok(f.names().includes('finishPending'));
  });
  await t.test('escalation with a reply: sent, stored, then WhatsApp alert and push', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply('The host will get back to you shortly. [ESCALATE]'), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.deepEqual(f.names(), ['humanize', 'preSendCheck', 'sendText', 'storeAssistant', 'writeAlert', 'notifyOwner', 'finishPending']);
    assert.deepEqual(f.calls.find((c) => c[0] === 'notifyOwner')[2], { push: 'escalation', reason: 'Guest needs help' });
  });
  await t.test('urgent escalation with no text: paged once, nothing sent', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply('[ESCALATE] [URGENT:LOCKOUT]'), WHO, f.deps);
    assert.equal(r.outcome, 'escalated_only');
    assert.deepEqual(f.calls.filter((c) => c[0] === 'notifyOwner').map((c) => c[1]), ['URGENT, guest is locked out']);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'notifyOwner').map((c) => c[2]?.push), ['lockout'], 'one push, not a second escalation push');
    assert.ok(!f.names().includes('sendText'));
  });
  await t.test('no escalation either: bot_error alert, pending kept', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply('[VIDEO_SENT:123]'), WHO, f.deps);
    assert.equal(r.outcome, 'empty_reply');
    assert.equal(f.calls.find((c) => c[0] === 'writeAlert')[1].reason, 'bot_error');
    assert.ok(f.names().includes('notifyOwnerThrottled'));
    assert.ok(!f.names().includes('sendText'));
    assert.ok(!f.names().includes('finishPending'), 'pending batch kept');
  });
});

test('Meta send failure', async (t) => {
  await t.test('text rejected: not stored, owner alerted, pending kept', async () => {
    const f = fakeDeps({ sendText: { ok: false, code: 131047, reason: 'Meta error 131047: Re-engagement message' } });
    const r = await deliverReply(parseAiReply('Here is the info. [ESCALATE]'), WHO, f.deps);
    assert.equal(r.outcome, 'send_failed');
    assert.ok(!f.names().includes('storeAssistant'), 'failed reply is not stored as a sent bot message');
    assert.ok(!f.names().includes('finishPending'), 'pending batch kept');
    const alert = f.calls.find((c) => c[0] === 'writeAlert')[1];
    assert.equal(alert.reason, 'bot_error');
    assert.equal(alert.errorType, 'meta_send_failed');
    const [, key, text] = f.calls.find((c) => c[0] === 'notifyOwnerThrottled');
    assert.equal(key, 'meta_131047');
    assert.match(text, /^Reply to the guest failed to send: Meta error 131047: Re-engagement message \(it was an escalation: I am locked out/);
  });
  await t.test('video rejected, text stands on its own: text sent, stored without the video marker, owner alerted', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 131053, reason: 'Meta error 131053: Media upload error' } });
    const r = await deliverReply(parseAiReply('[VIDEO:975338858914982]\nPaid parking under Carrefour.'), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.deepEqual(f.calls.find((c) => c[0] === 'storeAssistant'), ['storeAssistant', 'Paid parking under Carrefour.']);
    const [, key, text] = f.calls.find((c) => c[0] === 'notifyOwnerThrottled');
    assert.equal(key, 'video_131053');
    assert.equal(text, 'The parking video could not be sent (Meta error 131053: Media upload error). The guest got the text-only version.');
    assert.equal(f.calls.find((c) => c[0] === 'writeAlert')[1].errorType, 'video_send_failed');
  });
  await t.test('video sent: the marker is stored so it is not resent later', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('[VIDEO:975338858914982]\nPaid parking under Carrefour.'), WHO, f.deps);
    assert.deepEqual(f.calls.find((c) => c[0] === 'storeAssistant'), ['storeAssistant', 'Paid parking under Carrefour.\n[VIDEO_SENT:975338858914982]']);
  });
  await t.test('video-only reply whose video fails: the text-only version is sent instead', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 'network', reason: 'could not reach Meta' } });
    const r = await deliverReply(parseAiReply('[VIDEO:975338858914982]'), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.match(f.calls.find((c) => c[0] === 'sendText')[1], /^We do not have private parking/);
  });
  await t.test('unknown video id and a text that points at it: nothing sent, pending kept', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 'unknown_video', reason: 'no video with id 42' } });
    const r = await deliverReply(parseAiReply('[VIDEO:42]\nHere it is.'), WHO, f.deps);
    assert.equal(r.outcome, 'send_failed');
    assert.ok(!f.names().includes('sendText'));
  });
});

test('no duplicate urgent alert when a run is replaced by a newer one', async () => {
  const urgentPlan = parseAiReply('I am contacting our team right now and will update you shortly. [ESCALATE] [URGENT:LOCKOUT]');
  const runA = fakeDeps({ decision: 'newer_message' }); // guest wrote again while A was generating
  const runB = fakeDeps({ decision: 'send' });
  assert.equal((await deliverReply(urgentPlan, WHO, runA.deps)).outcome, 'stopped_newer');
  assert.equal((await deliverReply(urgentPlan, WHO, runB.deps)).outcome, 'sent');
  const pages = [...runA.calls, ...runB.calls].filter((c) => c[0] === 'notifyOwner');
  assert.equal(pages.length, 1, 'owner paged exactly once');
  assert.deepEqual(runA.names(), ['humanize', 'preSendCheck'], 'run A: no send, no alert, pending untouched');
  // urgent page goes out after the pre-send check and before the guest-facing send
  assert.deepEqual(runB.names(), ['humanize', 'preSendCheck', 'notifyOwner', 'sendText', 'storeAssistant', 'writeAlert', 'finishPending']);
});

test('angry guest: alerts the owner only after the pre-send check, sends nothing', async (t) => {
  await t.test('replaced by a newer run: no alert', async () => {
    const f = fakeDeps({ decision: 'newer_message' });
    assert.equal((await deliverReply(parseAiReply('[URGENT:ANGRY]'), WHO, f.deps)).outcome, 'stopped_newer');
    assert.deepEqual(f.names(), ['preSendCheck']);
  });
  await t.test('check passes: one urgent alert, nothing sent to the guest', async () => {
    const f = fakeDeps();
    assert.equal((await deliverReply(parseAiReply('[URGENT:ANGRY]'), WHO, f.deps)).outcome, 'angry_alerted');
    assert.deepEqual(f.names(), ['preSendCheck', 'writeAlert', 'notifyOwner', 'finishPending']);
    assert.deepEqual(f.calls[1][1], { reason: 'angry_guest', urgency: true });
    assert.equal(f.calls[2][1], 'URGENT, angry or complaining guest: I am locked out, the code does not work');
    assert.ok(!f.names().includes('sendText'));
  });
});

test('owner replied during generation: nothing sent, no alerts', async () => {
  const f = fakeDeps({ decision: 'owner_replied' });
  const r = await deliverReply(parseAiReply('Sure thing. [ESCALATE] [URGENT:ISSUE]'), WHO, f.deps);
  assert.equal(r.outcome, 'stopped_owner');
  assert.deepEqual(f.names(), ['humanize', 'preSendCheck', 'finishPending']);
});

test('video tag is recognized anywhere in the reply and never sent as text', async (t) => {
  const ID = '1819258012553462';
  await t.test('at the end (the live test on 2 Oct)', () => {
    const p = parseAiReply(`Please click the button and scroll in your direction to adjust it.\n\n[VIDEO:${ID}]`);
    assert.equal(p.videoId, ID);
    assert.equal(p.text, 'Please click the button and scroll in your direction to adjust it.');
  });
  await t.test('at the start, on its own line', () => {
    const p = parseAiReply(`[VIDEO:${ID}]\nFor hot water, press the button on the right handle.`);
    assert.equal(p.videoId, ID);
    assert.equal(p.text, 'For hot water, press the button on the right handle.');
  });
  await t.test('in the middle, inline', () => {
    const p = parseAiReply(`Here is how it works [VIDEO:${ID}] the right handle controls the pressure.`);
    assert.equal(p.videoId, ID);
    assert.equal(p.text, 'Here is how it works the right handle controls the pressure.');
  });
  await t.test('two tags: the first is sent, both removed', () => {
    const p = parseAiReply(`[VIDEO:111]\nText. [VIDEO:222]`);
    assert.equal(p.videoId, '111');
    assert.equal(p.text, 'Text.');
  });
  await t.test('with escalation tags around it', () => {
    const p = parseAiReply(`Sorry, checking now. [VIDEO:${ID}] [ESCALATE]`);
    assert.equal(p.videoId, ID);
    assert.equal(p.escalate, true);
    assert.equal(p.text, 'Sorry, checking now.');
  });
  await t.test('no tag: no video', () => {
    assert.equal(parseAiReply('Just text.').videoId, null);
  });
  await t.test('delivery sends the video first, then the text without the tag, and stores the marker', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply(`Please adjust it.\n\n[VIDEO:${ID}]`), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.deepEqual(f.calls.filter((c) => c[0] === 'sendVideo' || c[0] === 'sendText'), [['sendVideo', ID], ['sendText', 'Please adjust it.']]);
    assert.deepEqual(f.calls.find((c) => c[0] === 'storeAssistant'), ['storeAssistant', `Please adjust it.\n[VIDEO_SENT:${ID}]`]);
  });
});

test('push notification for every escalation, urgent alert and bot error, next to the WhatsApp alert', async (t) => {
  const pushOf = (f, name) => f.calls.filter((c) => c[0] === name).map((c) => c[c.length - 1]?.push).filter(Boolean);
  await t.test('locked out ([URGENT:LOCKOUT]): push "lockout"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('I am contacting our team right now and will update you shortly. [ESCALATE] [URGENT:LOCKOUT]'), WHO, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['lockout']);
    assert.equal(f.calls.filter((c) => c[0] === 'notifyOwner').length, 1, 'one WhatsApp alert, no second escalation alert');
  });
  await t.test('flooding / security ([URGENT:ISSUE]): push "issue"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('We are looking into this right now and will update you shortly. [ESCALATE] [URGENT:ISSUE]'), WHO, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['issue']);
  });
  await t.test('guest waiting for a person ([URGENT:WAITING]): push "waiting", one WhatsApp alert, the guest still gets the reply', async () => {
    const f = fakeDeps();
    const plan = parseAiReply("Sorry for the wait, I've let the host know you're waiting. They'll message you shortly. [ESCALATE] [URGENT:WAITING]");
    assert.equal(plan.urgent, 'WAITING');
    assert.equal(plan.escalate, true);
    assert.equal(plan.text, "Sorry for the wait, I've let the host know you're waiting. They'll message you shortly.");
    await deliverReply(plan, { ...WHO, guestText: 'no one came' }, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['waiting']);
    const alerts = f.calls.filter((c) => c[0] === 'notifyOwner');
    assert.equal(alerts.length, 1, 'one WhatsApp alert, no second escalation alert');
    assert.equal(alerts[0][1], 'URGENT, guest is waiting for someone: no one came');
    assert.ok(f.calls.some((c) => c[0] === 'sendText'), 'the reply is sent to the guest');
  });
  await t.test('angry guest ([URGENT:ANGRY]): push "angry"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('[URGENT:ANGRY]'), WHO, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['angry']);
  });
  await t.test('normal escalation: one WhatsApp alert and one push "escalation"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('Let me check on that and get back to you shortly. [ESCALATE]'), WHO, f.deps);
    assert.equal(f.calls.filter((c) => c[0] === 'notifyOwner').length, 1);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['escalation']);
  });
  await t.test('tag-only escalation: push "escalation"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('[ESCALATE]'), WHO, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), ['escalation']);
  });
  await t.test('owner replied before the send: no alert, no push', async () => {
    const f = fakeDeps({ decision: 'owner_replied' });
    await deliverReply(parseAiReply('Let me check on that and get back to you shortly. [ESCALATE]'), WHO, f.deps);
    assert.deepEqual(pushOf(f, 'notifyOwner'), []);
  });
  await t.test('normal reply: no alert, no push', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('Check-in starts at 3pm.'), WHO, f.deps);
    assert.deepEqual([...pushOf(f, 'notifyOwner'), ...pushOf(f, 'notifyOwnerThrottled')], []);
  });
  await t.test('bot error, empty reply: push "bot_error"', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply('[VIDEO_SENT:123]'), WHO, f.deps);
    const opts = f.calls.find((c) => c[0] === 'notifyOwnerThrottled')[3];
    assert.deepEqual(opts, { push: 'bot_error', reason: 'its reply was empty' });
  });
  await t.test('bot error, Meta refused the text: push "bot_error" with the reason', async () => {
    const f = fakeDeps({ sendText: { ok: false, code: 131047, reason: 'Meta error 131047: Re-engagement message' } });
    await deliverReply(parseAiReply('Here is the info.'), WHO, f.deps);
    const opts = f.calls.find((c) => c[0] === 'notifyOwnerThrottled')[3];
    assert.equal(opts.push, 'bot_error');
    assert.match(opts.reason, /reply failed to send: Meta error 131047/);
  });
  await t.test('bot error, Meta refused the video: push "bot_error"', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 131053, reason: 'Meta error 131053: Media upload error' } });
    await deliverReply(parseAiReply('[VIDEO:975338858914982]\nPaid parking under Carrefour.'), WHO, f.deps);
    assert.equal(f.calls.find((c) => c[0] === 'notifyOwnerThrottled')[3].push, 'bot_error');
  });
});

test('16 Oct bag storage chat: a failed video never leaves a text that points at it', async (t) => {
  const BAG = '1804812277340997';
  const failed = { ok: false, code: 100, reason: 'Meta error 100: Param video.id is not a valid whatsapp business account media attachment ID' };
  for (const reply of [
    `[VIDEO:${BAG}]\nGood morning. Yes, you can leave your bags in our hallway storage area before check-in. You can leave your bags in the hallway storage area shown in the video, through the door it shows, under camera surveillance.`,
    `[VIDEO:${BAG}]\nSorry about that, let me send it over. You can leave your bags in the hallway storage area shown in the video, under camera surveillance.`,
    `[VIDEO:${BAG}]\nHere it is, sorry about that.`,
  ]) {
    await t.test(reply.split('\n')[1].slice(0, 40), async () => {
      const f = fakeDeps({ sendVideo: failed });
      const r = await deliverReply(parseAiReply(reply), WHO, f.deps);
      assert.equal(r.outcome, 'sent');
      const sent = f.calls.find((c) => c[0] === 'sendText')[1];
      assert.doesNotMatch(sent, /video|photo|here it is|let me send/i);
      assert.match(sent, /glass door/);
      assert.match(sent, /13 24 13#/);
      assert.equal(f.calls.find((c) => c[0] === 'storeAssistant')[1], sent, 'stored = what the guest got, no [VIDEO_SENT]');
    });
  }
  await t.test('video sent: the text and the marker go out as before', async () => {
    const f = fakeDeps();
    await deliverReply(parseAiReply(`[VIDEO:${BAG}]\nHere it is, sorry about that.`), WHO, f.deps);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'sendVideo' || c[0] === 'sendText'), [['sendVideo', BAG], ['sendText', 'Here it is, sorry about that.']]);
    assert.equal(f.calls.find((c) => c[0] === 'storeAssistant')[1], `Here it is, sorry about that.\n[VIDEO_SENT:${BAG}]`);
  });
});

test('bag storage photos', async (t) => {
  const BAG = '1804812277340997';
  const reply = `[VIDEO:${BAG}]\nYou can leave your bags before check-in. Go to the entrance in the first photo, then the glass door in the second photo. The smart lock code is 13 24 13#. Please leave your bags under the camera, and keep passports, laptops and other valuables with you.`;
  await t.test('photos sent: photos first, then the text, marker stored', async () => {
    const f = fakeDeps();
    const r = await deliverReply(parseAiReply(reply), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.deepEqual(f.names().slice(2, 4), ['sendVideo', 'sendText'], 'media before text');
    assert.match(f.calls.find((c) => c[0] === 'storeAssistant')[1], /first photo[\s\S]*\[VIDEO_SENT:1804812277340997\]$/);
  });
  await t.test('a photo fails: text-only version (no "photo"), owner alerted', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 'media_link', reason: 'image link answered HTTP 404' } });
    const r = await deliverReply(parseAiReply(reply), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    const sent = f.calls.find((c) => c[0] === 'sendText')[1];
    assert.doesNotMatch(sent, /photo/i);
    assert.match(sent, /Clean House/);
    assert.match(sent, /13 24 13#/);
    assert.equal(f.calls.find((c) => c[0] === 'notifyOwnerThrottled')[2], 'The bag storage photos could not be sent (image link answered HTTP 404). The guest got the text-only version.');
  });
  await t.test('hot water video not set up yet: mixer text only, no alert', async () => {
    const f = fakeDeps({ sendVideo: { ok: false, code: 'not_configured', reason: 'no permanent file is set for the hot water video' } });
    const r = await deliverReply(parseAiReply('[VIDEO:1819258012553462]\nFor hot water, press the button on the right handle.'), WHO, f.deps);
    assert.equal(r.outcome, 'sent');
    assert.equal(f.calls.find((c) => c[0] === 'sendText')[1], 'For hot water, press the button on the right handle.');
    assert.ok(!f.names().includes('writeAlert') && !f.names().includes('notifyOwnerThrottled'), 'no alert for a known gap');
  });
});

// The exact reply sent on 24 Nov (guest ...1031, 7-2): a greeting, the model's
// self-correction, then a second answer, all in one WhatsApp message.
const BAD_REPLY_2026_11_24 = 'Good to hear from you again. How can I help?\n\nWait, the guest is asking about cleaning, let me address that directly.\n\nGood morning, let me check on that and get back to you shortly.';

test('findReasoningLeak: leaks and two-answer replies are caught, normal replies pass', async (t) => {
  const { findReasoningLeak } = require('./replyDelivery');
  await t.test('the 24 Nov reply is caught', () => {
    assert.ok(findReasoningLeak(BAD_REPLY_2026_11_24));
    assert.ok(findReasoningLeak(parseAiReply(BAD_REPLY_2026_11_24).text), 'also after tag parsing and the tone guard');
  });
  await t.test('each piece of it is caught on its own', () => {
    for (const leak of [
      'Wait, the guest is asking about cleaning.',
      'The guest is asking about cleaning, so here is the answer.',
      'Let me address that directly. Daily cleaning is a paid service.',
      'Sure. Actually, let me check on that and get back to you shortly.',
      'Actually, I should escalate this. Let me check on that and get back to you shortly.',
      'Good to hear from you again. How can I help?\n\nGood morning, let me check on that and get back to you shortly.',
      'Hello, how can I help?\n\nHello, check-in starts at 3pm.',
      'Hmm, this guest wants a late checkout. Let me check availability.',
      'The guest\'s message is a request for cleaning.',
      'Guest\'s newest message is in English, so reply in English. The direct booking scenario: "We don\'t take direct bookings."',
      'The room/apartment type is unknown, so per the rules I will escalate.',
    ]) assert.ok(findReasoningLeak(leak), leak);
  });
  await t.test('normal replies pass, including the guest page and fixed replies', () => {
    for (const ok of [
      'Hi, please fill in this form to get your check-in instructions, everything will be available on that page: app.maxelaapartments.com/checkin-guest',
      'Your door code and step-by-step instructions are on your check-in page, just scroll down through the steps: app.maxelaapartments.com/checkin-guest',
      'Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: app.maxelaapartments.com/checkin-guest',
      'Yes, you need to be out of the apartment during the cleaning. The guest must be out of the apartment while we clean.',
      'Good to hear from you again. How can I help?',
      'Hi, how can I help you?',
      'Hi, how can I help you? Your booking for 21-24 October is confirmed.',
      'Please wait for 5-6 seconds after scanning the QR code, then the door opens.',
      'Thank you for letting us know. Have a safe trip, we hope to see you again.',
      'Let me check on that and get back to you shortly.',
      'Thanks for letting us know, I need to check this with the team and get back to you shortly.',
      'ცხელი წყლისთვის დააჭირეთ მარჯვენა სახელურის ღილაკს და დაატრიალეთ ქვემოთ, თქვენკენ.',
    ]) assert.equal(findReasoningLeak(ok), null, ok);
  });
});

test('planWithLeakRetry: one retry, then the reply is blocked if it still leaks', async (t) => {
  const { planWithLeakRetry } = require('./replyDelivery');
  const clean = 'Daily cleaning is not included in your reservation price. It is available as an optional paid service.';
  await t.test('a clean first reply: no retry', async () => {
    let calls = 0;
    const r = await planWithLeakRetry(clean, parseAiReply, async () => { calls++; return clean; });
    assert.equal(calls, 0);
    assert.equal(r.plan.leak, undefined);
  });
  await t.test('a leak, then a clean retry: the retry is sent', async () => {
    let calls = 0;
    const r = await planWithLeakRetry(BAD_REPLY_2026_11_24, parseAiReply, async () => { calls++; return clean; });
    assert.equal(calls, 1);
    assert.equal(r.plan.text, clean);
    assert.equal(r.plan.leak, undefined);
  });
  await t.test('a leak twice: blocked', async () => {
    const r = await planWithLeakRetry(BAD_REPLY_2026_11_24, parseAiReply, async () => BAD_REPLY_2026_11_24);
    assert.ok(r.plan.leak);
  });
  await t.test('a leak, and the retry call failed: blocked', async () => {
    const r = await planWithLeakRetry(BAD_REPLY_2026_11_24, parseAiReply, async () => null);
    assert.ok(r.plan.leak);
  });
  await t.test('[SILENT] is not checked', async () => {
    let calls = 0;
    await planWithLeakRetry('[SILENT] the guest is thanking the host', parseAiReply, async () => { calls++; return ''; });
    assert.equal(calls, 0);
  });
});

test('deliverReply: the exact 24 Nov reply is blocked, nothing sent, owner alerted with the guest message', async () => {
  const f = fakeDeps();
  const who = { name: 'A', room: '7-2', guestText: 'Hi, Good morning. Could someone come today to clean the bathroom, please?', mode: 'available' };
  const r = await deliverReply(parseAiReply(BAD_REPLY_2026_11_24), who, f.deps);
  assert.equal(r.outcome, 'leak_blocked');
  assert.ok(!f.names().includes('sendText') && !f.names().includes('storeAssistant') && !f.names().includes('humanize'));
  assert.equal(f.calls.find((c) => c[0] === 'writeAlert')[1].errorType, 'reasoning_leak');
  const [, issue, opts] = f.calls.find((c) => c[0] === 'notifyOwner');
  assert.match(issue, /clean the bathroom/);
  assert.equal(opts.push, 'bot_error', 'push next to the WhatsApp alert');
  assert.ok(f.names().includes('finishPending'));
});

test('deliverReply: a plan the worker marked as leaking is blocked even if the text looks fine', async () => {
  const f = fakeDeps();
  const r = await deliverReply({ ...parseAiReply('Let me check on that and get back to you shortly.'), leak: 'self-correction' }, WHO, f.deps);
  assert.equal(r.outcome, 'leak_blocked');
  assert.ok(!f.names().includes('sendText'));
});

test('deliverReply: a newer guest message wins over a leak alert', async () => {
  const f = fakeDeps({ decision: 'newer_message' });
  const r = await deliverReply(parseAiReply(BAD_REPLY_2026_11_24), WHO, f.deps);
  assert.equal(r.outcome, 'stopped_newer');
  assert.ok(!f.names().includes('notifyOwner'));
});

test('findForbiddenCode: door / lock codes blocked, the bag storage code and normal numbers allowed', () => {
  for (const t of ['Your door code is 4821#', 'The code for your door is 7 3 9 1 5', 'კარის კოდია 55912', 'Код от двери 4821', 'Enter 2580* at the keypad']) assert.equal(findForbiddenCode(t), true, t);
  for (const t of [
    'You can leave your bags before check-in. The smart lock code is 13 24 13#.',
    'Daily rate is 15 GEL, cash only. Location: https://maps.app.goo.gl/MruPY7q5RB1trNCz9',
    'Check-in starts at 3pm, checkout is before 12:00.',
    'If this is urgent please call the night contact number: +995555123456',
    'Could you send me your full name and your Booking.com confirmation number?',
    'WiFi network "maxela 6-2", password "example-wifi-10".',
    'Room 30 GEL, Apartment 50 GEL, 3 Bedroom Apartment 70 GEL.',
  ]) assert.equal(findForbiddenCode(t), false, t);
});

test('deliverReply: a reply with a door code is replaced by the check-in page pointer and the owner is told', async () => {
  const calls = [];
  const rec = (n) => async (...a) => { calls.push([n, ...a]); return { ok: true, id: 'x' }; };
  const deps = { log: { error: () => {}, warn: () => {}, log: () => {} }, humanize: async () => {}, preSendCheck: async () => 'send', sendVideo: rec('sendVideo'), sendText: rec('sendText'), storeAssistant: rec('storeAssistant'), writeAlert: rec('writeAlert'), notifyOwner: rec('notifyOwner'), notifyOwnerThrottled: rec('notifyOwnerThrottled'), finishPending: rec('finishPending') };
  await deliverReply(parseAiReply('Your door code is 4821#'), { name: 'A', guestText: 'code?', mode: 'available' }, deps);
  assert.equal(calls.find((c) => c[0] === 'sendText')[1], SAFE_CODE_REPLY);
  assert.match(SAFE_CODE_REPLY, /check-in page.*app\.maxelaapartments\.com\/checkin-guest/);
  assert.equal(calls.find((c) => c[0] === 'writeAlert')[1].errorType, 'code_blocked');
});

test('dropGreetingPrefix: the generic greeting goes when an answer follows it, stays alone', () => {
  assert.equal(dropGreetingPrefix('Hi, how can I help you? Your booking for 21-24 October is confirmed.'), 'Your booking for 21-24 October is confirmed.');
  assert.equal(dropGreetingPrefix('Hello, how can I help? Check-in starts at 3pm.'), 'Check-in starts at 3pm.');
  assert.equal(dropGreetingPrefix('გამარჯობა, რით შემიძლია დაგეხმაროთ? ჯავშანი დადასტურებულია.'), 'ჯავშანი დადასტურებულია.');
  assert.equal(dropGreetingPrefix('გამარჯობა, რით შეგვიძლია დაგეხმაროთ? ჯავშანი დადასტურებულია.'), 'ჯავშანი დადასტურებულია.');
  assert.equal(dropGreetingPrefix('Hi, how can we help? Your booking is confirmed.'), 'Your booking is confirmed.');
  assert.equal(dropGreetingPrefix('Good to hear from you again. How can I help? Check-in starts at 3pm.'), 'Check-in starts at 3pm.');
  for (const t of ['Hi, how can I help you?', 'Good to hear from you again. How can I help?', 'Hi, how can I help you? Thanks', 'Hi Zubair, your booking is confirmed.', 'Your door code is on your check-in page.']) assert.equal(dropGreetingPrefix(t), t, t);
});

test('deliverReply: a greeting before a real answer is not sent', async () => {
  const f = fakeDeps();
  await deliverReply(parseAiReply('Hi, how can I help you? Your Superior Apartment has two rooms in total.'), { name: 'A', guestText: 'two bedrooms?', mode: 'available' }, f.deps);
  assert.equal(f.calls.find((c) => c[0] === 'sendText')[1], 'Your Superior Apartment has two rooms in total.');
});

test('deliverReply: an escalation alert carries the whole stay and its length (Rule B), before the guest text', async () => {
  const f = fakeDeps();
  const who = { name: 'A', room: '7-2', guestText: 'Hi, Good morning. Could someone come today to clean the bathroom, please?', mode: 'available', ownerNote: 'Stay 1 Nov to 6 Dec, 35 nights; next arrival in 7-2: none in the next 30 days', stayLabel: 'stay 1 Nov to 6 Dec, 35 nights' };
  await deliverReply(parseAiReply('Sure, we\'ll check and arrange it for you. [ESCALATE]'), who, f.deps);
  const [, issue, opts] = f.calls.find((c) => c[0] === 'notifyOwner');
  assert.equal(issue, 'Guest needs help (mode available) [Stay 1 Nov to 6 Dec, 35 nights; next arrival in 7-2: none in the next 30 days]: Hi, Good morning. Could someone come today to clean the bathroom, please?');
  assert.deepEqual(opts, { push: 'escalation', reason: 'Guest needs help (stay 1 Nov to 6 Dec, 35 nights)' });
});

test('voice rule in code: the voice sentence is taken out when the guest also typed text or sent a photo', () => {
  const { dropVoiceReplyWhenTextSent } = require('./replyDelivery');
  const voice = "Sorry, we can't listen to voice messages here. Could you please send it as a text message?";
  const textAndVoice = [{ content: 'What time is checkout?' }, { content: '[audio]' }];
  assert.equal(dropVoiceReplyWhenTextSent(`Checkout is at 12:00. ${voice}`, textAndVoice), 'Checkout is at 12:00.');
  assert.equal(dropVoiceReplyWhenTextSent(`Checkout is at 12:00. As for the voice message, sorry, we can't listen to voice messages here. Could you please send it as a text message?`, textAndVoice), 'Checkout is at 12:00.');
  assert.equal(dropVoiceReplyWhenTextSent('გასვლა 12:00-ზეა.\n\nბოდიში, აქ ხმოვან შეტყობინებებს ვერ ვუსმენთ. შეგიძლიათ ტექსტური შეტყობინებით მოგვწეროთ?', [{ content: 'როდის არის გასვლა?' }, { content: '[audio]' }]), 'გასვლა 12:00-ზეა.');
  assert.equal(dropVoiceReplyWhenTextSent(`Thanks for the photo. ${voice}`, [{ content: '[image]' }, { content: '[audio]' }]), 'Thanks for the photo.');
  // Only a voice message: the voice reply stays
  assert.equal(dropVoiceReplyWhenTextSent(voice, [{ content: '[audio]' }]), voice);
  // A reply that is only the voice sentence is never emptied
  assert.equal(dropVoiceReplyWhenTextSent(voice, textAndVoice), voice);
  assert.equal(dropVoiceReplyWhenTextSent('Checkout is at 12:00.', textAndVoice), 'Checkout is at 12:00.');
});

test('13 Dec: the model\'s own notes before the reply are a leak (two real replies on Sonnet 5.5)', () => {
  const { findReasoningLeak } = require('./replyDelivery');
  const LEAK_CLEANING = 'Stay is 4 nights, so not longer than 5. Cleaning is a paid service for that.\n\nDaily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: https://example.test/checkin-guest';
  const LEAK_HOT_WATER = 'Guest is in an apartment, hot water works in the kitchen but not in the bathroom. That matches the hot water video scenario.\n\nFor hot water, press the button on the right handle and turn it down, towards you.';
  assert.equal(findReasoningLeak(LEAK_CLEANING), 'its own notes before the reply');
  assert.equal(findReasoningLeak(LEAK_HOT_WATER), 'its own notes before the reply');
  for (const ok of [
    'Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: https://example.test/checkin-guest',
    'For hot water, press the button on the right handle and turn it down, towards you.',
    'Your stay is 4 nights, from 10 to 14 December.',
    'Your door code is on your check-in page, please refresh it: https://example.test/checkin-guest',
    "Don't worry, our host is already on it and will write to you.",
  ]) assert.equal(findReasoningLeak(ok), null, ok);
});

test('the model correcting itself in Georgian is never sent (seen in a replay, 30 Dec)', () => {
  const { findReasoningLeak: leak } = require('./replyDelivery');
  for (const t of ['არის თუ არა ჩეკ-ინი 15:00 საათიდან. ეს ვარიანტი არ გამოდგება, მოდი სწორად დავწერო.\n\nჩეკ-ინი იწყება 15:00 საათიდან.', 'მოდი, თავიდან დავწერ. ჩეკ-ინი იწყება 15:00 საათიდან.']) assert.equal(leak(t), 'self-correction', t);
  for (const t of ['გთხოვთ თავიდან სცადეთ. ჩაწერეთ სახელი და გვარი ზუსტად როგორც რეზერვაციაში გაქვთ მითითებული.', 'ჩეკ-ინი იწყება 15:00 საათიდან.', 'სამწუხაროდ, ეს ვარიანტი თავისუფალი არ არის.']) assert.equal(leak(t), null, t);
});
