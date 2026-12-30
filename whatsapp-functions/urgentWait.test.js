'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('./urgentWait');
const { parseAiReply, findReasoningLeak, findForbiddenCode, deliverReply } = require('./replyDelivery');
const { GLASS_DOOR_PHOTO } = require('./videos');
const { QR_REPEAT } = require('./qrWatch');
const { buildModeContext } = require('./botModes');
const { SEED, renderSystemPrompt } = require('./knowledge/knowledgeBase');

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 12, 12, 0);
const PAGE = SEED.properties.shartava.checkinPageUrl;
const BAG = SEED.policies.bagStorage;
const S = W.STEPS;
const trying = (...given) => ({ kind: 'LOCKOUT', stuck: true, openedAtMs: T0, lastTextAtMs: T0, steps: given, alertedAtMs: null, handedAtMs: null, updates: 0 });
const handed = (over = {}) => ({ ...trying('LOCK'), alertedAtMs: T0, handedAtMs: T0, ...over });
const APT = { roomCode: '6-2', property: 'Shartava', checkinOpen: 'yes', arrivalDay: false, formFilled: true };
const ROOM = { ...APT, roomCode: '0-2' };
const run = (raw, { w = null, at = 5, guestText = 'it still does not work', said = [], ctx = {} } = {}) => W.applyWait(parseAiReply(raw), {
  wait: w, nowMs: T0 + at * MIN, guestText, assistantTexts: said, ctx: { ...APT, guestTexts: [guestText], ...ctx },
});
const alertOf = (p) => (p.urgent ? `urgent ${p.pushOnly ? 'push' : 'whatsapp+push'}${p.reminder ? ' once' : ''}` : p.escalate ? 'normal' : null);

/** Plays a whole chat: [minute, guest text, model tags] -> what the guest and the owner get. */
function chat(turns, ctx = {}) {
  let w = null; const said = []; const guestTexts = []; const out = [];
  for (const [at, guestText, raw] of turns) {
    guestTexts.unshift(guestText);
    const r = W.applyWait(parseAiReply(raw), { wait: w, nowMs: T0 + at * MIN, guestText, assistantTexts: said, ctx: { ...APT, guestTexts: [...guestTexts], ...ctx } });
    if (r.plan.text) said.push(r.plan.text);
    if (r.wait !== undefined) w = r.wait;
    out.push({ text: r.plan.text, action: r.action, alert: alertOf(r.plan), photo: r.plan.videoId, silent: r.plan.silent });
  }
  return out;
}
const texts = (out) => out.map((o) => o.text);
const alerts = (out) => out.map((o) => o.alert);

test('the owner\'s messages, word for word', () => {
  const P = PAGE;
  const want = {
    SIGNIN: [`Please tap "Sign out" at the top of the check-in page, then sign in again with your new booking's details: ${P}`, `გვერდის ზემოთ დააჭირეთ „Sign out“-ს, შემდეგ კი ხელახლა შედით ახალი ჯავშნის დეტალებით: ${P}`],
    NAME: [`Please try again. Enter your first and last name exactly as on the reservation and the first day of your booking: ${P}`, `გთხოვთ თავიდან სცადეთ. ჩაწერეთ სახელი და გვარი ზუსტად როგორც რეზერვაციაში გაქვთ მითითებული და ჯავშნის პირველი დღე: ${P}`],
    REFRESH: [`Please refresh the page, the code should show then. ${P}`, `გთხოვთ გადატვირთეთ გვერდი, წესით უნდა გამოჩნდეს კოდი. ${P}`],
    QR: [`Please refresh the page, the QR should show then. ${P}`, `გთხოვთ გადატვირთეთ გვერდი, წესით უნდა გამოჩნდეს QR. ${P}`],
    ARRIVAL: ['Scroll down on the check-in page and follow the photos.', 'შესვლის ინსტრუქციის გვერდზე ჩამოსქროლეთ ქვემოთ და მიყევით სურათებს.'],
    LOCK: ["Please don't press the round button on the door handle. First touch the screen; when the digits appear, enter the code and press #.", 'გთხოვთ არ დააჭიროთ სახელურზე მრგვალ ღილაკს. ჯერ შეეხეთ ეკრანს, ციფრები რომ გამოჩნდება შეიყვანეთ კოდი და ბოლოს დააჭირეთ #.'],
    MAINDOOR: ['Are you at the glass door on the right side of the building, to the left of the corner? It should have a smart lock on it.', 'შენობის მარჯვენა მხარეს, კუთხიდან მარცხნივ, შუშის კართან ხართ? სმარტ საკეტი უნდა ეყენოს.'],
    ATDOOR: ['The code is 13 24 13#. Touch the screen so the digits appear, type the code and press #.', 'კოდია 13 24 13#. შეეხეთ ეკრანს, რომ ციფრები გამოჩნდეს, აკრიფეთ კოდი და ბოლოს დააჭირეთ #.'],
    ROOMS_DOOR: ['On the right side of the building, on the Clean House side, in the left corner: the glass door with the smart lock.', 'შენობის მარჯვენა მხარეს, სუფთა სახლის მხარეს, კუთხეში მარცხნივ, შუშის კარი სმარტ საკეტით.'],
    APARTMENTS_DOOR: [`Your entrance is the black door in the right corner, on the right side of the building. Open it with the QR code. The QR is on your check-in page: ${P}`, `თქვენი შესასვლელი შენობის მარჯვენა მხარეს, მარჯვენა კუთხეშია, შავი კარი. QR კოდით გააღეთ კარი. QR შესვლის ინსტრუქციების გვერდზეა: ${P}`],
    SCREENSHOT: [`The QR code changes every day, so a screenshot won't work. Please open the page directly: ${P}`, `QR კოდი ყოველდღე იცვლება, ამიტომ სქრინშოტი არ იმუშავებს. გთხოვთ, გვერდი პირდაპირ გახსნათ: ${P}`],
    QRSYSTEM: ["Sorry, the QR code system isn't working. I'll write to the company so they change the code.", 'ბოდიში, QR კოდის სისტემა არ მუშაობს, მივწერთ კომპანიას რომ შეცვალონ კოდი.'],
    FORM: [`Please fill in the check-in form first, your entrance instructions will appear on the same page: ${P}`, `ჯერ შეავსეთ ჩეკ-ინის ფორმა, შესვლის ინსტრუქცია იგივე გვერდზე გამოჩნდება: ${P}`],
  };
  assert.deepEqual(Object.fromEntries(Object.entries(S).map(([k, v]) => [k, [v.en, v.ka]])), want);
  assert.deepEqual([W.HANDOVER.en, W.HANDOVER.ka], ["I'm a virtual assistant. Unfortunately I can't solve this, so I've passed it to the host, who will write to you here as soon as possible.", 'ვირტუალური ასისტენტი ვარ, სამწუხაროდ პრობლემას ვერ ვაგვარებ, ამიტომ მასპინძელს გადავეცი და რაც შეიძლება მალე მოგწერთ.']);
  assert.deepEqual([W.WHO_REPLY.en, W.WHO_REPLY.ka], ["I'm a virtual assistant and I answer guests' messages. The host will write to you here.", 'ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ. მასპინძელი აქვე მოგწერთ.']);
  assert.deepEqual(W.UPDATES, {
    en: ["The host hasn't replied yet, I've reminded them again.", "Still no reply from the host, sorry for the wait. I've reminded them again.", "I'm still trying to reach the host. They'll see all your messages here."],
    ka: ['მასპინძელს ჯერ არ უპასუხია, კიდევ ერთხელ შევახსენეთ.', 'მასპინძელს ჯერ კიდევ არ უპასუხია, ბოდიშს გიხდით ლოდინისთვის. კიდევ ერთხელ შევახსენეთ.', 'ისევ ვცდილობთ მასპინძელთან დაკავშირებას. აქ დაწერილ ყველა შეტყობინებას ნახავს.'],
  });
  assert.deepEqual(W.BAGS_INTRO, { en: 'While you wait, you can leave your bags:', ka: 'სანამ ელოდებით, ბარგის დატოვება შეგიძლიათ:' });
  for (const lang of ['en', 'ka']) {
    for (const t of [...Object.values(S).map((s) => s[lang]), W.HANDOVER[lang], W.WHO_REPLY[lang], ...W.UPDATES[lang]]) {
      assert.doesNotMatch(t, /[!—–]/, t);
      assert.doesNotMatch(t, /shortly|right away|escalat/i, t);
      assert.equal(findReasoningLeak(t), null, t);
      assert.equal(findForbiddenCode(t), false, t);
    }
    for (const s of Object.values(S)) assert.doesNotMatch(s[lang], /\bhost\b|team|owner|მასპინძ|გუნდ/i, s[lang]);
  }
});

test('the guest can fix it: steps without any alert', async (t) => {
  await t.test('a QR screenshot: one message, no alert', () => {
    const out = chat([[0, "The QR code doesn't open the door, I use the screenshot from yesterday", '[URGENT:LOCKOUT] [STEP:SCREENSHOT]'], [4, 'it opened, thanks', '[SOLVED]']]);
    assert.deepEqual(texts(out), [S.SCREENSHOT.en, W.SOLVED_REPLY.en]);
    assert.deepEqual(alerts(out), [null, null]);
  });
  await t.test('two different steps, then the handover with the urgent alert, 3 updates, then nothing', () => {
    const out = chat([
      [0, 'We are outside and the page shows no code', '[URGENT:LOCKOUT] [STEP:REFRESH]'],
      [3, 'nothing changed', '[STEP:ARRIVAL]'],
      [6, 'still no', '[STEP:LOCK]'],
      [10, 'hello', '[WAIT_UPDATE]'],
      [26, 'hello', '[WAIT_UPDATE]'], [46, 'hello', '[WAIT_UPDATE]'], [66, 'hello', '[WAIT_UPDATE]'], [86, 'hello', '[WAIT_UPDATE]'],
    ]);
    assert.deepEqual(texts(out), [S.REFRESH.en, S.ARRIVAL.en, W.HANDOVER.en, '', ...W.UPDATES.en, '']);
    assert.deepEqual(alerts(out), [null, null, 'urgent whatsapp+push', null, 'urgent push once', 'urgent push once', 'urgent push once', null]);
    assert.equal(out[3].action, 'defer', 'a nudge after 4 minutes waits for the 20');
    assert.equal(out[7].silent, true, 'after the third update: nothing to anybody');
  });
  await t.test('a step is never given twice', () => {
    assert.equal(run('[STEP:REFRESH]', { w: trying('REFRESH'), said: [S.REFRESH.en] }).plan.text, W.HANDOVER.en);
    assert.equal(run('[URGENT:LOCKOUT] [STEP:SIGNIN]', { said: [S.SIGNIN.en] }).plan.text, W.HANDOVER.en, 'given before in this chat');
  });
  await t.test('whatever else the model wrote is not sent', () => {
    assert.equal(run("It looks like the code isn't active yet, the host must unlock it. [URGENT:LOCKOUT] [STEP:REFRESH]").plan.text, S.REFRESH.en);
  });
  await t.test('a guest who has no code is not told to type it', () => {
    assert.equal(run('[URGENT:LOCKOUT] [STEP:LOCK]', { guestText: 'the code does not show' }).plan.text, S.REFRESH.en);
  });
  await t.test('"ok please", "I will try": nothing sent, nothing changes', () => {
    for (const guestText of ['Ok please', 'Yes please', 'ok I will try', 'one moment']) {
      const r = run('[STEP:ARRIVAL]', { w: trying('REFRESH'), guestText });
      assert.equal(r.plan.silent, true, guestText);
      assert.equal(r.wait, undefined);
    }
    assert.equal(run('[STEP:ARRIVAL]', { w: trying('REFRESH'), guestText: 'Please' }).plan.text, S.ARRIVAL.en, '"please" alone is a nudge');
  });
  await t.test('it works: a short wish, the problem is over', () => {
    const r = run('[SOLVED]', { w: trying('LOCK'), guestText: 'ok it opened, thanks' });
    assert.deepEqual([r.plan.text, r.wait, r.solved, alertOf(r.plan)], [W.SOLVED_REPLY.en, null, true, null]);
  });
  await t.test('before the handover, an answer never mentions the host', () => {
    assert.equal(run('The nearest parking is under Carrefour. The host will write to you.', { w: trying('REFRESH') }).plan.text, 'The nearest parking is under Carrefour.');
    const r = run("Thank you, I've passed this on and our host will get back to you shortly. [ESCALATE]", { w: trying('NAME'), guestText: 'I tried again, the same' });
    assert.deepEqual([r.plan.text, alertOf(r.plan)], [W.HANDOVER.en, 'urgent whatsapp+push'], 'the owner\'s handover instead');
  });
});

test('the right door first', async (t) => {
  await t.test('0- room: "main door" -> question with the photo -> yes -> its code -> still closed -> handover, urgent', () => {
    const out = chat([
      [0, "The main door doesn't open", '[URGENT:LOCKOUT] [STEP:MAINDOOR]'], [2, 'yes', '[SILENT]'], [5, "still doesn't open", '[STEP:LOCK]'],
    ], ROOM);
    assert.deepEqual(texts(out), [S.MAINDOOR.en, S.ATDOOR.en, W.HANDOVER.en]);
    assert.deepEqual(alerts(out), [null, null, 'urgent whatsapp+push']);
    assert.deepEqual(out.map((o) => o.photo), [GLASS_DOOR_PHOTO, null, null]);
  });
  await t.test('the answer is read in code, in both languages', () => {
    for (const yes of ['Yes', 'yes we are', 'Yes, but it does not open', 'კი', 'დიახ', 'ok']) assert.ok([S.ATDOOR.en, S.ATDOOR.ka].includes(run('[SILENT]', { w: trying('MAINDOOR'), guestText: yes, ctx: ROOM }).plan.text), yes);
    for (const no of ['No', 'no, we are at the black door', 'not sure', 'Yes the black door', 'entrance 3', 'არა']) assert.ok([S.ROOMS_DOOR.en, S.ROOMS_DOOR.ka].includes(run('[STEP:WRONGDOOR]', { w: trying('MAINDOOR'), guestText: no, ctx: ROOM }).plan.text), no);
  });
  await t.test('0- room at the black door: where the glass door is, with the photo; then its code', () => {
    const out = chat([[0, 'We are at the black door and it does not open', '[URGENT:LOCKOUT] [STEP:WRONGDOOR]'], [4, 'ok we are here now, what is the code', '[STEP:ATDOOR]'], [8, 'it does not react', '[STEP:LOCK]']], ROOM);
    assert.deepEqual(texts(out), [S.ROOMS_DOOR.en, S.ATDOOR.en, W.HANDOVER.en]);
    assert.equal(out[0].photo, GLASS_DOOR_PHOTO);
  });
  await t.test('after the glass door, the lock of the room itself is another door', () => {
    assert.equal(run('[STEP:LOCK]', { w: trying('MAINDOOR', 'ATDOOR'), guestText: 'we are inside, our room door does not open', ctx: ROOM }).plan.text, S.LOCK.en);
  });
  await t.test('6-/7- apartment at the glass door: the black door, and never the glass door\'s code', () => {
    for (const tag of ['WRONGDOOR', 'MAINDOOR', 'ATDOOR']) {
      const r = run(`[URGENT:LOCKOUT] [STEP:${tag}]`, { guestText: 'we are at the glass door' });
      assert.deepEqual([r.plan.text, r.plan.videoId, alertOf(r.plan)], [S.APARTMENTS_DOOR.en, null, null], tag);
    }
  });
  await t.test('a 0- guest has no QR code: a door that wants one is the wrong door', () => {
    for (const tag of ['QR', 'SCREENSHOT']) assert.equal(run(`[STEP:${tag}]`, { guestText: 'the QR does not work', ctx: ROOM }).plan.text, S.ROOMS_DOOR.en);
  });
  await t.test('a unit we do not know: only the steps that fit everywhere', () => {
    for (const tag of ['MAINDOOR', 'ATDOOR', 'WRONGDOOR']) assert.equal(run(`[URGENT:LOCKOUT] [STEP:${tag}]`, { guestText: 'the door does not open', ctx: { roomCode: '', property: null } }).plan.text, S.ARRIVAL.en);
  });
  await t.test('a photo of a red smart lock', () => {
    const r = run('[URGENT:LOCKOUT] [STEP:LOCK]', { guestText: '[image]', ctx: ROOM });
    assert.deepEqual([r.plan.text, alertOf(r.plan)], [S.LOCK.en, null]);
  });
});

test('a real emergency', async (t) => {
  await t.test('flooding, security, a dead lock: the handover and the alert at once', () => {
    for (const raw of ['[URGENT:LOCKOUT] [STEP:NONE]', '[URGENT:ISSUE]', '[URGENT:WAITING]']) {
      const r = run(raw);
      assert.equal(r.plan.text, W.HANDOVER.en);
      assert.equal(alertOf(r.plan), 'urgent whatsapp+push');
      assert.equal(r.firstAlert, true);
      assert.ok(r.wait.handedAtMs && r.wait.alertedAtMs);
    }
  });
  await t.test('waiting for towels, cleaning or a repair can wait: one normal alert, whatever tag the model chose', () => {
    for (const guestText of ['You said someone brings the towels at 15:00, no one came', "the cleaner didn't come", 'nobody came to fix the TV', 'დამლაგებელი არ მოვიდა']) {
      const r = run('[URGENT:WAITING]', { guestText });
      assert.deepEqual([alertOf(r.plan), r.wait, /[Ⴀ-ჿ]/.test(r.plan.text)], ['normal', undefined, /[Ⴀ-ჿ]/.test(guestText)], guestText);
    }
    assert.equal(alertOf(run('[URGENT:WAITING]', { guestText: 'no one came, we agreed on 13:00' }).plan), 'urgent whatsapp+push');
    assert.equal(alertOf(run('[URGENT:WAITING]', { guestText: 'the cleaner locked us out, we are outside' }).plan), 'urgent whatsapp+push');
  });
  await t.test('the QR system is down: message 11 and the alert; then the handover without a second alert', () => {
    const out = chat([[0, 'QR code does not open the door', '[STEP:QR]'], [3, 'and now?', '[STEP:QR]'], [25, 'hello', '[WAIT_UPDATE]']], { qrStale: true });
    assert.deepEqual(texts(out), [S.QRSYSTEM.en, W.HANDOVER.en, W.UPDATES.en[0]]);
    assert.deepEqual(alerts(out), ['urgent whatsapp+push', null, 'urgent push once']);
    assert.equal(run('[STEP:SCREENSHOT]', { guestText: 'my QR screenshot', ctx: { qrStale: true } }).plan.qrSystem, true);
    assert.equal(run('[STEP:REFRESH]', { guestText: 'the QR does not show' }).plan.text, S.QR.en, 'with a current code: refresh');
    assert.equal(run('[STEP:QR]', { guestText: 'QR?', ctx: { ...ROOM, qrStale: true } }).plan.urgent, null, 'a 0- guest does not need it');
  });
  await t.test('flooding during the steps is a new problem with its own WhatsApp alert', () => {
    assert.equal(alertOf(run('[URGENT:ISSUE]', { w: trying('REFRESH') }).plan), 'urgent whatsapp+push');
  });
  await t.test('the host wrote after an alert, and the guest still cannot get in: the same emergency, alerted at once by push', () => {
    const r = run('[URGENT:LOCKOUT] [STEP:REFRESH]', { guestText: 'it shows a countdown', said: [S.SIGNIN.en, W.HANDOVER.en, W.UPDATES.en[0]], ctx: { emergency: true } });
    assert.deepEqual([r.plan.text, alertOf(r.plan), r.firstAlert], [S.REFRESH.en, 'urgent push', true]);
    const next = run('[STEP:NONE]', { w: r.wait, at: 30, said: [W.HANDOVER.en, W.UPDATES.en[0], S.REFRESH.en] });
    assert.deepEqual([next.plan.text, alertOf(next.plan)], [W.UPDATES.en[1], 'urgent push once']);
  });
  await t.test('updates stay 20 minutes apart also over two problems', () => {
    const r = run('[STEP:NONE]', { w: { ...trying('REFRESH'), alertedAtMs: T0, lastUpdateAtMs: T0 }, at: 12, said: [W.HANDOVER.en, W.UPDATES.en[0]] });
    assert.deepEqual([r.action, r.dueMs], ['defer', T0 + 20 * MIN]);
  });
  await t.test('an angry guest still gets nothing', () => assert.equal(run('[URGENT:ANGRY]', { w: handed() }).plan.angry, true));
});

test('the host\'s quiet time: the alert now, the message to the guest later, no second alert', () => {
  const first = run('[URGENT:ISSUE]', { guestText: 'water everywhere' });
  const w = W.quietWait(first, null, T0 + 5 * MIN);
  assert.deepEqual([w.kind, w.handedAtMs, w.alertedAtMs, w.steps], ['ISSUE', null, T0 + 5 * MIN, []]);
  const later = run('[URGENT:ISSUE]', { w, at: 15, guestText: 'water everywhere' });
  assert.deepEqual([later.plan.text, alertOf(later.plan), !!later.firstAlert], [W.HANDOVER.en, null, false]);
  assert.equal(run('[URGENT:LOCKOUT] [STEP:REFRESH]', { guestText: 'the page shows no code' }).firstAlert, false, 'something the guest can fix is not an alert');
  const qr = run('[STEP:QR]', { guestText: 'the QR does not work', ctx: { qrStale: true } });
  const q2 = run('[STEP:QR]', { w: W.quietWait(qr, null, T0 + 5 * MIN), at: 15, guestText: 'the QR does not work', ctx: { qrStale: true, emergency: true } });
  assert.deepEqual([q2.plan.text, alertOf(q2.plan)], [S.QRSYSTEM.en, null]);
});

test('not at the door, early arrival, no form', async (t) => {
  const early = { checkinOpen: 'no' };
  const lockout = '[URGENT:LOCKOUT] [STEP:REFRESH]';
  await t.test('before 15:00 and nobody said the room is ready: the 3pm answer, never urgent', () => {
    const out = chat([[0, 'we are at the building, the page shows a countdown', lockout], [3, 'but we are here, we cannot get in', '[URGENT:LOCKOUT] [STEP:NONE]']], early);
    assert.equal(out[0].text, W.EARLY_REPLY.en);
    assert.deepEqual(alerts(out), [null, 'normal']);
    assert.equal(run('[STEP:QR]', { guestText: 'QR not working', ctx: { ...early, qrStale: true } }).plan.text, W.EARLY_REPLY.en);
  });
  await t.test('the host said they can come in: a lockout at any hour', () => {
    for (const host of ['You can move now. I will unlock', 'room is ready', 'მზად არის']) assert.equal(run(lockout, { ctx: { ...early, hostTexts: [host] } }).plan.text, S.REFRESH.en, host);
    assert.equal(run(lockout, { ctx: { ...early, hostTexts: ['Cleaner is not at the place'] } }).plan.text, W.EARLY_REPLY.en);
  });
  await t.test('a page problem days before the stay: the handover and one normal alert', () => {
    const out = chat([[0, "The check-in page can't find my booking", '[STEP:NAME]'], [5, 'same thing', '[STEP:NONE]'], [9, 'hello?', '[SILENT]']], { checkinOpen: 'unknown', roomCode: '', property: null });
    assert.deepEqual(texts(out), [S.NAME.en, W.HANDOVER.en, '']);
    assert.deepEqual(alerts(out), [null, 'normal', null]);
  });
  await t.test('a new booking alone can wait; outside the door it cannot', () => {
    assert.equal(alertOf(run('[STEP:NONE]', { w: run('[STEP:SIGNIN] [URGENT:LOCKOUT]', { guestText: 'I have a new booking', ctx: { checkinOpen: 'unknown' } }).wait, ctx: { checkinOpen: 'unknown' } }).plan), 'normal');
    assert.equal(alertOf(run('[STEP:NONE]', { w: run('[STEP:SIGNIN]', { guestText: 'I have a new booking, we are outside' }).wait }).plan), 'urgent whatsapp+push');
  });
  await t.test('a screenshot and "I have a new booking", but the model only wrote "let me check": the sign-in step', () => {
    const r = run('შევამოწმებ და მალე მოგწერთ. [ESCALATE]', { guestText: '[image]\nახალი ჯავშანი მაქვს' });
    assert.deepEqual([r.plan.text, r.plan.escalate], [S.SIGNIN.ka, false]);
  });
  await t.test('"how do we get in?" without the form: fill in the form', () => {
    const r = run('[URGENT:LOCKOUT] [STEP:ARRIVAL]', { guestText: 'we are outside the building, how do we get in?', ctx: { formFilled: false } });
    assert.deepEqual([r.plan.text, alertOf(r.plan)], [S.FORM.en, null]);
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
    assert.deepEqual(texts(out), [S.REFRESH.en, W.WHO_REPLY.en, S.ARRIVAL.en, W.HANDOVER.en]);
    assert.deepEqual(alerts(out), [null, null, null, 'urgent whatsapp+push']);
  });
  await t.test('asked together with "it does not work": the handover says it', () => {
    assert.equal(run('[WHO] [STEP:NONE]', { w: trying('REFRESH', 'ARRIVAL'), guestText: 'Are you a bot? The code still does not work at all' }).plan.text, W.HANDOVER.en);
  });
  await t.test('in a normal chat: the answer, one normal alert (the host will write), then the rest', () => {
    const r = run(`${W.WHO_REPLY.en} The nearest parking is under Carrefour. [ESCALATE]`, { guestText: 'Is there parking? And who are you?' });
    assert.deepEqual([r.plan.text, alertOf(r.plan)], [`${W.WHO_REPLY.en}\n\nThe nearest parking is under Carrefour.`, 'normal']);
    assert.equal(run('Hi, how can I help you?', { guestText: 'are you a robot' }).plan.text.startsWith(W.WHO_REPLY.en), true, 'also when the model dodged it');
  });
  await t.test('what counts as the question', () => {
    for (const q of ['Are u not the host', 'are you the host?', 'Who are you?', 'who is this', 'Are you a bot?', 'am I talking to a robot', 'is this a real person', 'თქვენ მასპინძელი ხართ?', 'ვინ ხართ?', 'ბოტი ხართ?', 'вы бот?']) assert.ok(W.asksWho(q), q);
    for (const q of ['Can you tell the host?', 'is the host coming?', 'who will clean the room?', 'Are you there?', 'is there a person who can help', 'where is the host']) assert.ok(!W.asksWho(q), q);
  });
});

test('after the handover', async (t) => {
  await t.test('bag storage: the owner\'s line, then the existing message with its photos, once', () => {
    const r = run('[WAIT_UPDATE]', { w: handed(), at: 21, guestText: 'we are here with our suitcases' });
    assert.equal(r.plan.text, `${W.UPDATES.en[0]}\n\n${W.BAGS_INTRO.en}\n\n${BAG.reply.en}`);
    assert.equal(r.plan.videoId, BAG.mediaId);
    const bags = { w: handed(), at: 21, guestText: 'our bags' };
    assert.equal(run('[WAIT_UPDATE]', { ...bags, ctx: { stayTexts: [BAG.reply.en] } }).plan.videoId, null);
    assert.equal(run('[WAIT_UPDATE]', { ...bags, ctx: { property: null } }).plan.videoId, null);
    assert.equal(run('[WAIT_UPDATE]', { ...bags, w: handed({ steps: ['MAINDOOR', 'ATDOOR'] }), ctx: ROOM }).plan.videoId, null, 'not behind the door that does not open');
  });
  await t.test('a request is passed on, a reason is never given', () => {
    assert.equal(run('Let me check on that and get back to you shortly. [ESCALATE]', { w: handed() }).plan.text, W.PASSED_ON.en);
    assert.equal(run("That sounds right, it's because you didn't check out.", { w: handed() }).action, 'defer');
    assert.equal(run('Yes, there is paid parking next door.', { w: handed() }).plan.text, 'Yes, there is paid parking next door.');
  });
});

test('the reply language is the guest\'s', () => {
  const ka = (guestText, raw = '[URGENT:LOCKOUT] [STEP:REFRESH]', ctx = {}) => run(raw, { guestText, ctx }).plan.text.includes(W.STEPS.REFRESH.ka);
  assert.equal(ka('კართან ვართ და კოდი არ ჩანს'), true);
  assert.equal(ka('The door code does not show, we are outside', '[URGENT:LOCKOUT] [STEP:REFRESH] [KA]'), false);
  assert.equal(ka('kodi ar chans, kartan vdgavart', '[URGENT:LOCKOUT] [STEP:REFRESH] [KA]'), true, 'Georgian in Latin letters');
  assert.equal(ka('[image]', undefined, { guestTexts: ['[image]', 'კოდი სად არის'] }), true, 'a photo: the words before it');
});

test('openWait, recentEmergency and the rules the model gets', () => {
  assert.ok(W.openWait({ wait: trying() }, T0 - MIN, T0 + 30 * MIN), 'a Host message from before does not close it');
  assert.equal(W.openWait({ wait: trying() }, T0 + MIN, T0 + 30 * MIN), null, 'the host wrote');
  assert.equal(W.openWait({ wait: trying() }, NaN, T0 + 181 * MIN), null);
  assert.equal(W.openWait({ wait: null }, NaN, T0), null);
  assert.equal(W.recentEmergency({ wait: handed() }, T0 + 60 * MIN), true);
  for (const s of [undefined, { wait: null }, { wait: trying() }]) assert.equal(W.recentEmergency(s, T0), false, 'never alerted, or solved');
  assert.equal(W.recentEmergency({ wait: handed() }, T0 + 181 * MIN), false);
  assert.deepEqual(W.waitContextLines(null, T0), []);
  const [solving] = W.waitContextLines(trying('REFRESH'), T0, '6-2');
  assert.match(solving, /Never mention the host/);
  assert.match(solving, /Steps already given: REFRESH\./);
  assert.doesNotMatch(solving, /\[STEP:REFRESH\]|WAIT_UPDATE|MAINDOOR/);
  assert.match(solving, /\[STEP:SCREENSHOT\]/);
  const [room] = W.waitContextLines(trying('MAINDOOR'), T0, '0-2');
  assert.match(room, /You just asked whether they are at the glass door/);
  assert.doesNotMatch(room, /\[STEP:QR\]/);
  assert.match(W.waitContextLines(handed(), T0)[0], /\[WAIT_UPDATE\]/);
  assert.doesNotMatch(renderSystemPrompt(SEED), /WAIT_UPDATE|\[SOLVED\]/, 'those tags exist only while a problem is open');
});

test('no open problem: the reply is untouched; something broken stays one normal alert; a stray tag reaches the owner', () => {
  const plan = parseAiReply('Sorry for the inconvenience, let me check on this and get back to you shortly. [ESCALATE]');
  const r = W.applyWait(plan, { wait: null, nowMs: T0, guestText: 'The TV is broken', assistantTexts: [], ctx: APT });
  assert.equal(r.plan, plan);
  assert.equal(alertOf(r.plan), 'normal');
  assert.equal(r.wait, undefined);
  assert.equal(run('[WAIT_UPDATE]').plan.escalate, true);
});

test('what the owner\'s phone and WhatsApp get', async () => {
  const send = async (plan) => {
    const calls = [];
    const { outcome } = await deliverReply(plan, { guestText: 'hello?', mode: 'available' }, {
      log: { log() {}, warn() {}, error() {} }, humanize: async () => {}, preSendCheck: async () => 'send', sendVideo: async () => ({ ok: true }),
      sendText: async () => { calls.push('text'); return { ok: true }; }, storeAssistant: async () => {}, writeAlert: async () => {},
      notifyOwner: async (issue, o) => { calls.push([issue, o]); }, notifyOwnerThrottled: async () => {}, finishPending: async () => {},
    });
    return [outcome, ...calls];
  };
  assert.deepEqual(await send(run('[URGENT:LOCKOUT] [STEP:REFRESH]').plan), ['sent', 'text'], 'no alert while trying');
  assert.deepEqual(await send(run('[STEP:NONE]', { w: trying('REFRESH') }).plan), ['sent', ['URGENT, guest is locked out', { push: 'lockout' }], 'text']);
  assert.deepEqual(await send(run('[WAIT_UPDATE]', { w: handed(), at: 21 }).plan), ['sent', ['URGENT, guest is locked out', { push: 'lockout', pushOnly: true, reminder: true }], 'text']);
  assert.deepEqual(await send(run('[STEP:QR]', { guestText: 'QR', ctx: { qrStale: true } }).plan), ['sent', ['URGENT, the QR code has not been updated and a guest cannot get in', { push: 'qr' }], 'text']);
});

test('repeated urgent push: every 10 minutes for one hour, until opened, answered, replaced or over', () => {
  const payload = { title: 'URGENT: Shartava 6-2 locked out', body: 'Test Guest: the code does not work', url: '/checkin-admin', tag: 'x', ack: 'https://f.test/alert-seen?t=1' };
  const rep = W.newRepeat({ id: 'A', ackToken: 't', payload, nowMs: T0 });
  const at = (n, over = {}, r = rep) => W.repeatDecision({ repeat: r, id: 'A', n, latestOwnerMs: NaN, nowMs: T0 + n * 10 * MIN, ...over });
  let pushes = 0;
  for (let n = 1; ; n += 1) { const d = at(n, {}, { ...rep, count: n - 1 }); if (!d.push) break; pushes += 1; if (d.last) break; }
  assert.equal(pushes, 6);
  assert.equal(at(3, {}, { ...rep, seenAtMs: T0 + 11 * MIN }).push, false);
  assert.equal(at(3, { latestOwnerMs: T0 + 11 * MIN }).reason, 'the host replied');
  assert.equal(at(3, { latestOwnerMs: T0 - MIN }).push, true);
  assert.equal(at(3, { id: 'OLD' }).reason, 'replaced by a newer alert');
  assert.equal(at(3, {}, { ...rep, count: 3 }).reason, 'already sent');
  assert.equal(at(3, { nowMs: T0 + 90 * MIN }).reason, 'its time is over');
  assert.equal(at(3, { fixed: true }).reason, 'the problem is over');
  assert.equal(at(3, {}, null).push, false);
  assert.equal(W.repeatPayload(rep, 3).body, 'No answer for 30 min. Test Guest: the code does not work');
  assert.ok(!W.REPEAT_KINDS.includes('escalation') && !W.REPEAT_KINDS.includes('angry'));
});

test('the QR watch alert has its own, shorter series: 5 pushes in total, 5 minutes apart', () => {
  const rep = W.newRepeat({ id: 'A', ackToken: 't', payload: { title: 'x', body: 'The QR code has not been updated.' }, nowMs: T0, ...QR_REPEAT });
  const at = (n, over = {}) => W.repeatDecision({ repeat: { ...rep, count: n - 1 }, id: 'A', n, latestOwnerMs: NaN, nowMs: T0 + n * 5 * MIN, ...over });
  assert.deepEqual([1, 2, 3, 4].map((n) => at(n)), [1, 2, 3, 4].map((n) => ({ push: true, last: n === 4 })), 'the first push and 4 repeats');
  assert.equal(at(5).push, false);
  assert.equal(at(2, { nowMs: T0 + 40 * MIN }).reason, 'its time is over');
  assert.equal(W.repeatEveryMs(rep), 5 * MIN);
  assert.equal(W.repeatPayload(rep, 4).body, 'No answer for 20 min. The QR code has not been updated.');
  // A series started before this change has no numbers of its own: the normal ones.
  const { everyMs, times, ...old } = rep;
  assert.equal(W.repeatEveryMs(old), 10 * MIN);
  assert.equal(W.repeatDecision({ repeat: old, id: 'A', n: 5, latestOwnerMs: NaN, nowMs: T0 + 50 * MIN }).push, true);
});

test('the prompt and the code say the same', () => {
  const p = renderSystemPrompt(SEED);
  for (const t of [W.WHO_REPLY.en, W.WHO_REPLY.ka, W.PASSED_ON.en, W.PASSED_ON.ka, S.FORM.en, S.FORM.ka]) assert.ok(p.includes(t), t);
  for (const id of Object.keys(S).filter((k) => !['FORM', 'QRSYSTEM', 'ROOMS_DOOR', 'APARTMENTS_DOOR'].includes(k)).concat('WRONGDOOR', 'NONE')) assert.ok(p.includes(`[STEP:${id}]`), id);
  for (const line of p.split('\n').filter((l) => /\[URGENT:(LOCKOUT|ISSUE|WAITING)\]/.test(l))) assert.doesNotMatch(line, /shortly\. \[|let the host know/, line.slice(0, 120));
  assert.doesNotMatch(p, /alerting the team right away|I am alerting the team now to fix this/, 'no alert promised for a QR code the guest can refresh');
  assert.match(p, /Entrance 3, on the left side, is not ours\./);
  assert.doesNotMatch(buildModeContext('available', ''), /never be told they are talking to a bot/);
});

test('the model\'s notes about which case it is never reach the guest', () => {
  for (const t of ["This is a new question, so I'll answer it. The nearest parking is under Carrefour.", 'This is a new question the prompt answers, so I answer it normally.']) assert.ok(findReasoningLeak(t), t);
  assert.equal(findReasoningLeak('The nearest parking is under Carrefour, 15 GEL per day.'), null);
});
