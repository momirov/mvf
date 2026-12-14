import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { runAgent } from '../factory/agent.js';

const text = (t) => ({ type: 'text', text: t });
const tool = (id, command) => ({ type: 'tool_use', id, name: 'bash', input: { command } });
const reply = (stop_reason, ...content) => ({ stop_reason, content });

function sse(msg, usage) {
  const events = [['message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'stub', content: [], stop_reason: null, usage } }]];
  msg.content.forEach((block, index) => {
    const start = block.type === 'text' ? { ...block, text: '' } : { ...block, input: {} };
    const delta = block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) };
    events.push(['content_block_start', { index, content_block: start }], ['content_block_delta', { index, delta }], ['content_block_stop', { index }]);
  });
  events.push(['message_delta', { delta: { stop_reason: msg.stop_reason }, usage }], ['message_stop', {}]);
  return events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join('');
}

let server, client, dir, script, requests, inputTokens, usage;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ input_tokens: inputTokens }));
    }
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse(script[Math.min(requests.length - 1, script.length - 1)], usage));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  client = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${server.address().port}`, maxRetries: 0 });
  dir = mkdtempSync(join(tmpdir(), 'factory-'));
});
after(() => server.close());

const bash = async (command) => {
  const r = spawnSync('bash', ['-c', command], { cwd: dir, encoding: 'utf8' });
  return { code: r.status, output: r.stdout + r.stderr };
};
const run = (replies, options = {}) => {
  script = replies;
  requests = [];
  ({ inputTokens = 1, usage = { input_tokens: 1, output_tokens: 1 } } = options);
  return runAgent({ client, bash, task: 'do it', check: 'true', maxCostUsd: 5, ...options });
};
const lastUser = () => requests.at(-1).messages.at(-1);

test('runs a tool call, sends its result back, returns the summary', async () => {
  const summary = await run([reply('tool_use', tool('t1', 'echo hi > a.txt && echo done')), reply('end_turn', text('PR text'))]);
  assert.equal(summary, 'PR text');
  assert.equal(requests.length, 2);
  assert.deepEqual(lastUser().content, [{ type: 'tool_result', tool_use_id: 't1', content: 'done\n', is_error: false }]);
  assert.ok(existsSync(join(dir, 'a.txt')));
});

test('a failing check is fed back until it passes', async () => {
  const check = 'test -f ok.txt || { echo missing ok.txt; exit 1; }';
  const summary = await run(
    [reply('end_turn', text('first')), reply('tool_use', tool('t1', 'touch ok.txt')), reply('end_turn', text('second'))],
    { check },
  );
  assert.equal(summary, 'second');
  assert.equal(requests.length, 3);
  assert.match(requests[1].messages.at(-1).content, /missing ok\.txt/);
});

test('parallel tool calls return in one user message, failures flagged', async () => {
  await run([reply('tool_use', tool('a', 'echo one'), tool('b', 'exit 3')), reply('end_turn', text('ok'))]);
  assert.deepEqual(
    lastUser().content.map((r) => [r.tool_use_id, r.is_error]),
    [['a', false], ['b', true]],
  );
});

for (const stop of ['refusal', 'max_tokens']) {
  test(`${stop} rejects without running tools`, async () => {
    await assert.rejects(run([reply(stop, tool('t1', 'touch should-not-exist'))]), new RegExp(stop));
    assert.ok(!existsSync(join(dir, 'should-not-exist')));
  });
}

test('maxTurns rejects', async () => {
  await assert.rejects(run([reply('tool_use', tool('t1', 'true'))], { maxTurns: 3 }), /3 turns/);
  assert.equal(requests.length, 3);
});

test('stops before a request that could pass the spending cap', async () => {
  // $0.50 a turn: 10k input $0.04, 20k cache write $0.10, 300k cache read $0.06, 15k output $0.30
  const usage = { input_tokens: 10_000, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 300_000, output_tokens: 15_000 };
  await assert.rejects(run([reply('tool_use', tool('t1', 'true'))], { usage, maxCostUsd: 1.05 }), /Spending cap: \$1\.00 of \$1\.05/);
  assert.equal(requests.length, 2);
});

test('limits output to what the remaining budget can pay for', async () => {
  await run([reply('end_turn', text('ok'))], { inputTokens: 100_000, maxCostUsd: 1 });
  const worstCase = 100_000 * 5e-6 + requests[0].max_tokens * 20e-6;
  assert.ok(worstCase > 0.999 && worstCase <= 1, `worst case $${worstCase}`);
});

test('sends nothing when the prompt alone does not fit the cap', async () => {
  await assert.rejects(run([reply('end_turn', text('ok'))], { inputTokens: 200_000, maxCostUsd: 1 }), /Spending cap/);
  assert.equal(requests.length, 0);
});
