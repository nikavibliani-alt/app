'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callClaudeWithRetry, callClaudeWithTools, describeClaudeError, classifyError, buildCachedSystem, formatUsage, MODEL } = require('./claudeClient');

const KEY = 'sk-ant-test-SECRET-KEY';
const ok = (text) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }) });
const fail = (status, message) => ({ ok: false, status, json: async () => ({ type: 'error', error: { type: 'x', message } }) });

/** Fake fetch returning the scripted responses in order; records calls. */
function scripted(...responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    const next = responses.shift();
    if (typeof next === 'function') return next(init);
    return next;
  };
  return { fetchImpl, calls };
}
function recorder() {
  const lines = [];
  return { lines, log: { warn: (m) => lines.push(m), error: (m) => lines.push(m), log: (m) => lines.push(m) } };
}
const base = (extra) => ({ apiKey: KEY, system: 'sys', messages: [{ role: 'user', content: 'hi' }], sleep: async () => {}, ...extra });

test('success on the first attempt', async () => {
  const f = scripted(ok('Hello'));
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl }));
  assert.deepEqual({ ok: r.ok, text: r.text, attempts: r.attempts }, { ok: true, text: 'Hello', attempts: 1 });
  assert.equal(f.calls[0].headers['x-api-key'], KEY);
  assert.ok(f.calls[0].signal, 'request carries an abort signal for the timeout');
});

test('credit balance too low: no retry, classified, plain description', async () => {
  const f = scripted(fail(400, 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'));
  const rec = recorder();
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: rec.log }));
  assert.equal(r.ok, false);
  assert.equal(r.errorType, 'credit');
  assert.equal(r.status, 400);
  assert.equal(r.attempts, 1);
  assert.equal(f.calls.length, 1, 'not retried');
  assert.equal(describeClaudeError(r), 'Claude credit is empty');
  assert.match(rec.lines.join('\n'), /credit \(HTTP 400\)/);
});

test('529 overloaded, then success on the retry', async () => {
  const f = scripted(fail(529, 'Overloaded'), ok('Here you go'));
  const waits = [];
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, sleep: async (ms) => waits.push(ms), retryDelayMs: 1500, log: recorder().log }));
  assert.deepEqual({ ok: r.ok, text: r.text, attempts: r.attempts }, { ok: true, text: 'Here you go', attempts: 2 });
  assert.deepEqual(waits, [1500], 'waited once before retrying');
});

test('529 twice: fails after exactly two attempts', async () => {
  const f = scripted(fail(529, 'Overloaded'), fail(529, 'Overloaded'));
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: recorder().log }));
  assert.equal(r.errorType, 'overloaded');
  assert.equal(r.attempts, 2);
  assert.equal(f.calls.length, 2);
  assert.equal(describeClaudeError(r), 'Claude API error 529 (overloaded)');
});

test('timeout: the request is aborted, retried once, then reported as a timeout', async () => {
  const hang = (init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const f = scripted(hang, hang);
  const started = Date.now();
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, timeoutMs: 30, log: recorder().log }));
  assert.equal(r.ok, false);
  assert.equal(r.errorType, 'timeout');
  assert.equal(r.attempts, 2);
  assert.ok(Date.now() - started < 2000, 'both attempts were cut off by the timeout');
  assert.equal(describeClaudeError(r), 'Claude did not answer in time');
});

test('timeout on the first attempt, success on the retry', async () => {
  const hang = (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const f = scripted(hang, ok('Sorry for the wait'));
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, timeoutMs: 30, log: recorder().log }));
  assert.deepEqual({ ok: r.ok, text: r.text, attempts: r.attempts }, { ok: true, text: 'Sorry for the wait', attempts: 2 });
});

test('429 and 500 are retried; 400 and 401 are not', async () => {
  for (const status of [429, 500]) {
    const f = scripted(fail(status, 'temporary'), ok('fine'));
    const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: recorder().log }));
    assert.equal(r.ok, true, `${status} retried`);
  }
  for (const [status, type] of [[400, 'bad_request'], [401, 'auth']]) {
    const f = scripted(fail(status, 'nope'), ok('never reached'));
    const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: recorder().log }));
    assert.equal(r.errorType, type);
    assert.equal(f.calls.length, 1, `${status} not retried`);
  }
});

test('network error is retried', async () => {
  const f = scripted(() => { throw new TypeError('fetch failed'); }, ok('back online'));
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: recorder().log }));
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});

test('a 200 with no text counts as a failure, not an empty reply to send', async () => {
  const f = scripted({ ok: true, status: 200, json: async () => ({ content: [], stop_reason: 'end_turn' }) });
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: recorder().log }));
  assert.equal(r.ok, false);
  assert.equal(r.errorType, 'empty_response');
  assert.equal(f.calls.length, 1);
});

test('the API key never appears in logs or in the result', async () => {
  const f = scripted(fail(529, 'Overloaded'), fail(401, 'invalid x-api-key'));
  const rec = recorder();
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: rec.log }));
  assert.ok(!rec.lines.join('\n').includes(KEY));
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test('classifyError', () => {
  assert.equal(classifyError(400, 'Your credit balance is too low'), 'credit');
  assert.equal(classifyError(400, 'messages: roles must alternate'), 'bad_request');
  assert.equal(classifyError(403, ''), 'auth');
  assert.equal(classifyError(503, ''), 'server');
});

test('request body: one model constant (Sonnet 5.5: medium effort, room for thinking, refusal fallback), no sampling params', async () => {
  assert.equal(MODEL, 'claude-sonnet-5-5');
  const f = scripted(ok('Hi'));
  await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl }));
  const body = JSON.parse(f.calls[0].body);
  assert.equal(body.model, MODEL);
  assert.equal(body.max_tokens, 1500);
  assert.equal(body.thinking, undefined, '"disabled" is a 400 on Sonnet 5.5');
  assert.deepEqual(body.output_config, { effort: 'medium' });
  assert.equal(body.fallbacks, 'default');
  assert.equal(f.calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  for (const p of ['temperature', 'top_p', 'top_k']) assert.ok(!(p in body), `${p} never sent`);
  assert.equal(f.calls[0].headers['anthropic-version'], '2023-06-01');
});

test('model can be overridden per call (used by the old-vs-new replay)', async () => {
  const f = scripted(ok('Hi'));
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, model: 'claude-sonnet-5' }));
  assert.equal(JSON.parse(f.calls[0].body).model, 'claude-sonnet-5');
  assert.equal(r.model, 'claude-sonnet-5');
});

test('reads the first text block, even if a thinking block comes first; returns usage', async () => {
  const usage = { input_tokens: 212, cache_creation_input_tokens: 0, cache_read_input_tokens: 8150, output_tokens: 41 };
  const f = scripted({ ok: true, status: 200, json: async () => ({
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'We do not have a gym on site.' }],
    stop_reason: 'end_turn', usage,
  }) });
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl }));
  assert.equal(r.text, 'We do not have a gym on site.');
  assert.deepEqual(r.usage, usage);
  assert.equal(formatUsage(r.usage), 'in 212 · cache write 0 · cache read 8150 · out 41');
});

test('a reply cut off at max_tokens is returned but logged', async () => {
  const f = scripted({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: 'Partial' }], stop_reason: 'max_tokens' }) });
  const rec = recorder();
  const r = await callClaudeWithRetry(base({ fetchImpl: f.fetchImpl, log: rec.log }));
  assert.equal(r.ok, true);
  assert.match(rec.lines.join('\n'), /hit max_tokens \(500\)/);
});

test('buildCachedSystem: fixed prompt cached first, per-guest part after the breakpoint', () => {
  assert.deepEqual(buildCachedSystem('FIXED PROMPT', 'Guest name: Anna\nCURRENT_TBILISI_HOUR: 22'), [
    { type: 'text', text: 'FIXED PROMPT', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'Guest name: Anna\nCURRENT_TBILISI_HOUR: 22' },
  ]);
  assert.equal(buildCachedSystem('FIXED', '').length, 1);
  assert.equal(formatUsage(undefined), 'usage unavailable');
});

test('requestBodyFor: Sonnet 4.6 unchanged; Sonnet 5 and 5.5 ready', () => {
  const { requestBodyFor } = require('./claudeClient');
  const args = { system: [{ type: 'text', text: 'S' }], messages: [{ role: 'user', content: 'hi' }], maxTokens: 500 };
  assert.deepEqual(requestBodyFor('claude-sonnet-4-6', args), { body: { model: 'claude-sonnet-4-6', max_tokens: 500, system: args.system, messages: args.messages, thinking: { type: 'disabled' } }, headers: {} });
  const s5 = requestBodyFor('claude-sonnet-5', args);
  assert.deepEqual(s5.body.thinking, { type: 'disabled' });
  assert.equal(s5.body.max_tokens, 650, 'new tokenizer: ~30% more tokens');
  const s55 = requestBodyFor('claude-sonnet-5-5', args);
  assert.equal(s55.body.thinking, undefined, '"disabled" is a 400 on Sonnet 5.5');
  assert.deepEqual(s55.body.output_config, { effort: 'medium' });
  assert.equal(s55.body.max_tokens, 1500);
  assert.equal(s55.body.fallbacks, 'default');
  assert.deepEqual(s55.headers, { 'anthropic-beta': 'server-side-fallback-2026-07-01' });
});

test('a refusal is an error (nothing sent), not retried', async () => {
  const { callClaudeWithRetry, isRetryable, describeClaudeError } = require('./claudeClient');
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 200, json: async () => ({ stop_reason: 'refusal', stop_details: { category: 'reasoning_extraction' }, content: [] }) }; };
  const r = await callClaudeWithRetry({ apiKey: 'k', system: [], messages: [], model: 'claude-sonnet-5-5', fetchImpl, sleep: async () => {}, log: { warn() {}, error() {} } });
  assert.equal(r.ok, false);
  assert.equal(r.errorType, 'refusal');
  assert.equal(r.message, 'refusal (reasoning_extraction)');
  assert.equal(calls, 1);
  assert.equal(isRetryable('refusal'), false);
  assert.equal(describeClaudeError(r), 'Claude declined to answer (safety filter)');
});

// ---- Tools (check_availability) ----
const TOOL = { name: 'check_availability', description: 'd', input_schema: { type: 'object', properties: {} } };
const toolUse = (id, input, text = '') => ({ ok: true, status: 200, json: async () => ({ content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id, name: 'check_availability', input }], stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 3 } }) });

test('tools: no tools is exactly one plain call (unchanged request)', async () => {
  const f = scripted(ok('Hi'));
  const r = await callClaudeWithTools(base({ fetchImpl: f.fetchImpl }));
  assert.equal(r.text, 'Hi');
  assert.equal(f.calls.length, 1);
  assert.equal('tools' in JSON.parse(f.calls[0].body), false);
});

test('tools: a tool call is run, its result goes back, only the final text is returned', async () => {
  const f = scripted(toolUse('t1', { checkIn: '2026-12-20' }, 'Let me look.'), ok('Superior Apartment: about 75 to 100 GEL per night.'));
  const ran = [];
  const r = await callClaudeWithTools(base({ fetchImpl: f.fetchImpl, tools: [TOOL], runTool: async (name, input) => { ran.push([name, input]); return { ok: true, options: [] }; } }));
  assert.equal(r.ok, true);
  assert.equal(r.text, 'Superior Apartment: about 75 to 100 GEL per night.');
  assert.deepEqual(ran, [['check_availability', { checkIn: '2026-12-20' }]]);
  assert.deepEqual(r.toolCalls, [{ name: 'check_availability', input: { checkIn: '2026-12-20' } }]);
  assert.equal(r.calls, 2);
  const second = JSON.parse(f.calls[1].body);
  assert.deepEqual(second.tools, [TOOL]);
  assert.deepEqual(second.messages.slice(-2), [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'check_availability', input: { checkIn: '2026-12-20' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ ok: true, options: [] }) }] },
  ]);
  assert.equal(second.tool_choice, undefined);
});

test('tools: at most 2 tool calls, then Claude must answer in text', async () => {
  const f = scripted(toolUse('a', {}), toolUse('b', {}), ok('Done.'));
  let n = 0;
  const r = await callClaudeWithTools(base({ fetchImpl: f.fetchImpl, tools: [TOOL], runTool: async () => { n += 1; return { ok: true }; } }));
  assert.equal(n, 2);
  assert.equal(r.text, 'Done.');
  assert.deepEqual(JSON.parse(f.calls[2].body).tool_choice, { type: 'none' });
});

test('tools: each call keeps the retry (529 then success)', async () => {
  const f = scripted(toolUse('a', {}), fail(529, 'Overloaded'), ok('Done.'));
  const r = await callClaudeWithTools(base({ fetchImpl: f.fetchImpl, tools: [TOOL], runTool: async () => ({ ok: true }), log: recorder().log }));
  assert.equal(r.text, 'Done.');
  assert.equal(r.attempts, 2);
});

test('tools: the cached system block and the tools stay identical on every call', async () => {
  const f = scripted(toolUse('a', {}), ok('Done.'));
  const system = buildCachedSystem('fixed', 'per guest');
  await callClaudeWithTools(base({ system, fetchImpl: f.fetchImpl, tools: [TOOL], runTool: async () => ({ ok: true }) }));
  const [a, b] = f.calls.map((c) => JSON.parse(c.body));
  assert.deepEqual(a.system, b.system);
  assert.deepEqual(a.tools, b.tools);
  assert.deepEqual(a.system[0].cache_control, { type: 'ephemeral' });
});
