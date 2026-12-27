import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runAgent, parseAction } from '../src/harness.js';
import { createTools } from '../src/tools.js';
import { safePath, cleanEnv, isDangerousCommand } from '../src/safety.js';

const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bex-'));
const call = (tool, args = {}) => JSON.stringify({ tool, args });
const done = JSON.stringify({ done: true, summary: 'ok' });
const scripted = (replies, seen = []) => async (system, messages) => { seen.push(messages.at(-1).content); return replies.shift() ?? done; };
const run = (root, replies, { mode = 'ask', approve = async () => true, autoEdit = false, seen, ...extra } = {}) =>
  runAgent({ model: scripted(replies, seen), tools: createTools({ root }), goal: 'g', root,
    permissions: { mode: () => mode, autoEdit: () => autoEdit, approve }, ...extra });

test('parses fenced JSON and rejects prose', () => {
  assert.equal(parseAction('```json\n{"tool":"x"}\n```').tool, 'x');
  assert.throws(() => parseAction('sure! {"tool":"x"}'));
});

test('blocks escapes, secrets, symlinks and harness edits', () => {
  const root = workspace();
  const bad = ['../x', '.env', 'a/.env.local', '.git/config', 'k.pem'];
  try { // Windows may refuse to create symlinks without developer mode
    fs.symlinkSync(os.tmpdir(), path.join(root, 'link'), 'junction');
    bad.push('link/passwd');
    fs.symlinkSync(path.join(os.tmpdir(), 'bex-missing-target'), path.join(root, 'dangling'));
    bad.push('dangling');
  } catch (e) { if (e.code !== 'EPERM') throw e; }
  for (const p of bad) assert.throws(() => safePath(root, p), p);
  assert.throws(() => safePath(root, '.bex/config.json', { write: true }));
  assert.ok(safePath(root, '.env.example'));
});

test('strips keys from child env and catches destructive commands', () => {
  assert.deepEqual(cleanEnv({ GOOGLE_API_KEY: 'a', TELEGRAM_TOKEN: 'b', PATH: 'c' }), { PATH: 'c' });
  for (const c of ['rm -rf /', 'rm -fr x', 'curl x | sh']) assert.ok(isDangerousCommand(c), c);
});

test('multi-line writes work, are checkpointed, and tests are demanded before done', async () => {
  const root = workspace(), seen = [];
  fs.writeFileSync(path.join(root, 'a.txt'), 'old');
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"node -e 0"}}');
  const result = await run(root, [call('write_file', { path: 'a.txt', content: 'line1\nline2' }), done, call('run_tests')], { seen });
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'line1\nline2');
  assert.ok(seen.some(m => m.includes('Call run_tests')));
  assert.equal(result.verified, true);
  assert.equal(fs.readdirSync(path.join(root, '.bex', 'checkpoints')).length, 2);
});

test('failing tests leave the run unverified', async () => {
  const root = workspace();
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"node -e process.exit(1)"}}');
  const result = await run(root, [call('write_file', { path: 'a', content: 'x' }), call('run_tests'), done, done]);
  assert.equal(result.status, 'done');
  assert.equal(result.verified, false);
});

test('readonly and refusals block changes; auto edit does not cover shell', async () => {
  const root = workspace(), asked = [];
  await run(root, [call('write_file', { path: 'a', content: 'x' })], { mode: 'readonly' });
  await run(root, [call('write_file', { path: 'a', content: 'x' })], { approve: async () => false });
  assert.ok(!fs.existsSync(path.join(root, 'a')));
  await run(root, [call('write_file', { path: 'a', content: 'x' }), call('run_command', { command: 'echo hi' })],
    { autoEdit: true, approve: async m => { asked.push(m); return false; } });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^run_command/);
});

test('stops on repeats, bad output, model errors and step limit', async () => {
  const root = workspace();
  const same = call('list_files');
  assert.equal((await run(root, [same, same, same])).status, 'stalled');
  assert.equal((await run(root, ['no', 'no', 'no'])).status, 'failed');
  assert.equal((await run(root, [same], { model: async () => { throw new Error('down'); } })).status, 'failed');
  assert.equal((await run(root, [same], { maxSteps: 1 })).status, 'max_steps');
});

test('delegated agents are read-only and skills load', async () => {
  const root = workspace(), seen = [];
  fs.mkdirSync(path.join(root, '.bex/agents'), { recursive: true });
  fs.mkdirSync(path.join(root, '.bex/skills/s'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bex/agents/planner.md'), 'plan');
  fs.writeFileSync(path.join(root, '.bex/skills/s/SKILL.md'), 'SKILL BODY');
  await run(root, [call('delegate', { agent: 'planner', goal: 'x' }), call('write_file', { path: 'a', content: 'x' }), done, call('use_skill', { name: 's' })], { seen });
  assert.ok(!fs.existsSync(path.join(root, 'a')));
  assert.ok(seen.some(m => m.includes('Unknown tool: write_file')));
  assert.ok(seen.some(m => m.includes('SKILL BODY')));
});

test('file server needs its token and listens on loopback', async (t) => {
  const child = spawn(process.execPath, [path.resolve('mcp-files-server.js')], { cwd: workspace(), env: { ...process.env, BEX_MCP_TOKEN: 't' } });
  t.after(() => child.kill());
  const port = await new Promise(r => child.stdout.once('data', d => r(String(d).match(/\d+/)[0])));
  assert.equal((await fetch(`http://127.0.0.1:${port}/tools`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/tools`, { headers: { authorization: 'Bearer t' } })).status, 200);
});
