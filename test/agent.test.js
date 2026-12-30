import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '../src/agent.js';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { call, isolate, mockModel, say, tempDir } from './helpers.js';

async function setup(t, replies, overrides = {}, approve = async () => false) {
  isolate();
  const cwd = tempDir();
  const server = await mockModel(replies);
  t.after(server.close);
  process.env.BEX_OLLAMA_BASE_URL = server.url;
  const config = { ...loadConfig(cwd), provider: 'ollama', model: 'mock', ...overrides };
  const agent = new Agent({ cwd, config, store: new Store(cwd), approve });
  const lastResults = () => server.requests.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  return { agent, cwd, server, lastResults };
}

test('runs tools, keeps provider fields, saves the session and can undo', async (t) => {
  const { agent, cwd, server } = await setup(t, [
    call(['write_file', { path: 'a.txt', content: 'one' }, { extra_content: { google: { thought_signature: 'sig' } } }]),
    call(['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'two' }]),
    say('done')
  ]);
  assert.equal(await agent.send('make a file'), 'done');
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'two');
  assert.equal(server.requests[1].body.messages[2].tool_calls[0].extra_content.google.thought_signature, 'sig');
  assert.equal(agent.store.sessions().length, 1);
  agent.store.undo();
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one');
  agent.store.undo();
  assert.ok(!fs.existsSync(path.join(cwd, 'a.txt')));
});

test('commands need approval, secrets stay private and outside writes are refused', async (t) => {
  const asked = [];
  const { agent, cwd, lastResults } = await setup(t, [
    call(['run_command', { command: 'echo hi' }], ['read_file', { path: '.env' }], ['write_file', { path: '../escape.txt', content: 'x' }], ['run_command', { command: 'rm -rf /' }]),
    say('ok')
  ], {}, async (request) => { asked.push(request.tool); return false; });
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=abc');
  await agent.send('try things');
  assert.deepEqual(asked, ['run_command', 'read_file', 'write_file']);
  const results = lastResults();
  assert.match(results[3], /destructive/);
  assert.ok(results.every((r) => !r.includes('abc')));
  assert.ok(!fs.existsSync(path.join(cwd, '..', 'escape.txt')));
});

test('read-only mode blocks changes', async (t) => {
  const { agent, cwd, lastResults } = await setup(t, [
    call(['write_file', { path: 'a', content: 'x' }], ['delete_file', { path: 'keep' }]), say('ok')
  ], { permissions: 'readonly' });
  fs.writeFileSync(path.join(cwd, 'keep'), '');
  await agent.send('change');
  assert.ok(lastResults().every((r) => /read-only/.test(r)));
  assert.ok(fs.existsSync(path.join(cwd, 'keep')) && !fs.existsSync(path.join(cwd, 'a')));
});

test('moving a file is one undo step', async (t) => {
  const { agent, cwd } = await setup(t, [call(['move_file', { from: 'a', to: 'sub/b' }]), say('ok')]);
  fs.writeFileSync(path.join(cwd, 'a'), 'data');
  await agent.send('move');
  assert.ok(fs.existsSync(path.join(cwd, 'sub', 'b')) && !fs.existsSync(path.join(cwd, 'a')));
  agent.store.undo();
  assert.ok(!fs.existsSync(path.join(cwd, 'sub', 'b')));
  assert.equal(fs.readFileSync(path.join(cwd, 'a'), 'utf8'), 'data');
});

test('reminds the model once to test its changes', async (t) => {
  const { agent, cwd, server } = await setup(t, [
    call(['write_file', { path: 'x.js', content: '1' }]), say('finished'), say('cannot run tests here')
  ]);
  fs.writeFileSync(path.join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}');
  assert.equal(await agent.send('change code'), 'cannot run tests here');
  assert.match(server.requests[2].body.messages.at(-1).content, /run_tests/);
});

test('hooks can block a tool', async (t) => {
  const { agent, cwd, lastResults } = await setup(t, [call(['write_file', { path: 'a', content: 'x' }]), say('ok')],
    { hooks: { preToolUse: [{ matcher: 'write_file', command: 'node -e "console.log(\'no\');process.exit(2)"' }] } });
  await agent.send('write');
  assert.match(lastResults()[0], /Blocked by hook/);
  assert.ok(!fs.existsSync(path.join(cwd, 'a')));
});

test('sub-agents are read-only and return their findings', async (t) => {
  const { agent, cwd, lastResults, server } = await setup(t, [
    call(['spawn_agent', { task: 'look around' }]),
    call(['write_file', { path: 'a', content: 'x' }]),
    say('found nothing'),
    say('report')
  ], { permissions: 'trusted' });
  await agent.send('delegate');
  assert.ok(!server.requests[1].body.tools.some((x) => x.function.name === 'write_file'));
  assert.ok(!fs.existsSync(path.join(cwd, 'a')));
  assert.equal(lastResults()[0], 'found nothing');
});

test('an image viewed by the model is sent with the next request', async (t) => {
  const { agent, cwd, server } = await setup(t, [call(['view_image', { path: 'p.png' }]), say('a picture')]);
  fs.writeFileSync(path.join(cwd, 'p.png'), Buffer.from([137, 80, 78, 71]));
  await agent.send('look');
  assert.match(server.requests[1].body.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,/);
});

test('rate limits are retried', async (t) => {
  const { agent, server } = await setup(t, [{ status: 429 }, say('hello')]);
  assert.equal(await agent.send('hi'), 'hello');
  assert.equal(server.requests.length, 2);
});

test('a failed request leaves no dangling user turn', async (t) => {
  const { agent } = await setup(t, [{ status: 400 }]);
  await assert.rejects(agent.send('hi'), /HTTP 400/);
  assert.equal(agent.messages.length, 0);
});
