import test from 'node:test';
import assert from 'node:assert/strict';
import { complete, portable } from '../src/providers.js';
import { mockModel } from './helpers.js';

const history = [
  { role: 'user', content: 'read it' },
  { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read_file', args: '{"path":"a"}' }] },
  { role: 'tool', id: 't1', name: 'read_file', content: 'data' }
];
const tools = [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } }];

async function run(t, api, events, messages = [history[0]]) {
  const server = await mockModel([events]);
  t.after(server.close);
  const provider = { name: api, api, model: 'm', base: server.url, key: 'K', apiKey: 'secret' };
  let streamed = '';
  const reply = await complete(provider, { system: 'sys', messages, tools, onText: (x) => (streamed += x) });
  return { reply, streamed, request: server.requests[0], provider };
}

test('Anthropic Messages: text, thinking and tool use are kept for the next turn', async (t) => {
  const { reply, streamed, request, provider } = await run(t, 'anthropic', [
    { type: 'message_start', message: { usage: { input_tokens: 5 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'abc' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Looking' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu', name: 'read_file', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }
  ]);
  assert.equal(request.url, '/messages');
  assert.equal(request.headers['x-api-key'], 'secret');
  assert.equal(streamed, 'Looking');
  assert.deepEqual(reply.toolCalls, [{ id: 'tu', name: 'read_file', args: '{"path":"a"}' }]);
  assert.equal(reply.raw.data[0].signature, 'abc');
  assert.deepEqual(reply.raw.data[2].input, { path: 'a' });
  const turn = portable([history[0], { role: 'assistant', content: 'Looking', toolCalls: reply.toolCalls, raw: reply.raw }], provider);
  assert.equal(turn[1].raw, reply.raw);
});

test('OpenAI Responses: function calls and encrypted reasoning round-trip', async (t) => {
  const { reply, request } = await run(t, 'responses', [
    { type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'zz' } },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'f1', name: 'read_file', arguments: '{}' } },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }
  ]);
  assert.equal(request.url, '/responses');
  assert.equal(request.body.store, false);
  assert.equal(reply.toolCalls[0].id, 'f1');
  assert.equal(reply.raw.data[0].encrypted_content, 'zz');
});

test('history from another provider is flattened to plain text', async (t) => {
  const { request } = await run(t, 'chat', [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }], history);
  assert.deepEqual(request.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(request.body.messages[2].content, /called read_file/);
  assert.equal(request.headers.authorization, 'Bearer secret');
});

test('tool call fragments without an index are joined', async (t) => {
  const { reply } = await run(t, 'chat', [
    { choices: [{ delta: { tool_calls: [{ id: 'g1', function: { name: 'read_file', arguments: '{"pa' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: 'th":"a"}' } }] }, finish_reason: 'tool_calls' }] }
  ]);
  assert.deepEqual(reply.toolCalls, [{ id: 'g1', name: 'read_file', args: '{"path":"a"}' }]);
});

test('a stream that stops early is an error', async (t) => {
  await assert.rejects(run(t, 'chat', [{ choices: [{ delta: { content: 'par' } }] }]), /ended early/);
});

test('parallel calls that reuse one index stay separate', async (t) => {
  const call = (id, path) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path }) } }] } }] });
  const { reply } = await run(t, 'chat', [call('1', 'a'), call('2', 'b'), { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
  assert.deepEqual(reply.toolCalls.map((x) => x.args), ['{"path":"a"}', '{"path":"b"}']);
});
