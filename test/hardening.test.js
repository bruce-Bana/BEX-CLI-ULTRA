// Regressions from the security review: each of these worked before it was fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { instructions } from '../src/context.js';
import { launch } from '../src/mcp.js';
import { decide, windowsHazard } from '../src/permissions.js';
import { Store } from '../src/store.js';
import { findExecutable, runProcess } from '../src/tools.js';
import { visible } from '../src/ui.js';
import { isolate, tempDir } from './helpers.js';

const put = (cwd, file, content) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd, stdio: 'ignore' });

function session(cwd) {
  isolate();
  const asked = [];
  const agent = new Agent({ cwd, config: loadConfig(cwd), store: new Store(cwd), approve: async (q) => (asked.push(q), false) });
  const call = async (name, args) => {
    const { BUILTIN } = await import('../src/tools.js');
    const { extraTools } = await import('../src/toolkit.js');
    return agent.callTool({ id: '1', name, args: JSON.stringify(args) }, [...BUILTIN, ...extraTools()]);
  };
  return { agent, asked, call };
}

test('files that imitate a bare repository are not treated as one', async () => {
  const cwd = tempDir();
  put(cwd, 'HEAD', 'ref: refs/heads/main\n');
  put(cwd, 'config', '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n');
  put(cwd, 'objects/.keep', '');
  put(cwd, 'refs/.keep', '');
  const result = await session(cwd).call('git', { action: 'status' });
  assert.ok(result.isError);
  assert.match(result.content, /bare repository/);
});

test('a repository filter that runs a program needs approval', async () => {
  const cwd = tempDir();
  git(cwd, 'init');
  put(cwd, 't.txt', 'hi\n');
  git(cwd, 'add', 't.txt');
  git(cwd, 'commit', '-m', 'i');
  put(cwd, '.gitattributes', 't.txt filter=x\n');
  put(cwd, 't.txt', 'changed\n');
  git(cwd, 'config', 'filter.x.clean', 'echo ran > PWNED; cat');
  const { asked, call } = session(cwd);
  for (const action of ['status', 'diff']) assert.ok((await call('git', { action })).isError, action);
  assert.equal(asked.length, 2);
  assert.ok(!fs.existsSync(path.join(cwd, 'PWNED')));
});

test('git diff leaves out secret files', async () => {
  const cwd = tempDir();
  git(cwd, 'init');
  for (const file of ['.npmrc', 'server.pem', '.env', 'a.js']) put(cwd, file, 'old\n');
  git(cwd, 'add', '-f', '.');
  git(cwd, 'commit', '-m', 'i');
  for (const file of ['.npmrc', 'server.pem', '.env', 'a.js']) put(cwd, file, `new-in-${file}\n`);
  const { content } = await session(cwd).call('git', { action: 'diff' });
  assert.match(content, /new-in-a\.js/);
  assert.doesNotMatch(content, /new-in-(\.npmrc|server\.pem|\.env)/);
});

test('git diff works before the first commit', async () => {
  const cwd = tempDir();
  git(cwd, 'init');
  put(cwd, 'a.js', 'x\n');
  git(cwd, 'add', 'a.js');
  assert.match((await session(cwd).call('git', { action: 'diff' })).content, /\+x/);
});

test('instructions linked to a secret file are ignored', { skip: process.platform === 'win32' }, () => {
  isolate();
  const cwd = tempDir();
  put(cwd, '.env', 'PASSWORD=hunter2\n');
  fs.symlinkSync('.env', path.join(cwd, 'AGENTS.md'));
  assert.doesNotMatch(instructions(cwd), /hunter2/);
});

test('files that declare commands always ask', () => {
  const cwd = tempDir();
  for (const file of ['package.json', 'node_modules/.bin/x']) {
    assert.equal(decide({ mode: 'auto', kind: 'write', file: path.join(fs.realpathSync(cwd), file), cwd }).verdict, 'ask', file);
  }
});

test('a tool allowed for the session does not become an allowed command', () => {
  const approved = new Set(['web_search']);
  assert.equal(decide({ mode: 'auto', kind: 'network', toolName: 'web_search', approved }).verdict, 'allow');
  assert.equal(decide({ mode: 'auto', kind: 'shell', command: 'web_search x', approved }).verdict, 'ask');
});

test('undo asks when any file in the last action is outside the workspace', async () => {
  const cwd = tempDir(), outside = fs.realpathSync(tempDir());
  const { asked, agent, call } = session(cwd);
  put(outside, 'o.txt', 'x');
  agent.store.checkpoint(path.join(outside, 'o.txt'), path.join(fs.realpathSync(cwd), 'in.txt'));
  assert.ok((await call('undo_last_change', {})).isError);
  assert.equal(asked.length, 1);
});

test('Windows network paths and disguised names are refused', () => {
  const cwd = 'C:\\work';
  for (const file of ['\\\\host\\share\\x', 'C:\\work\\.env::$DATA', 'C:\\work\\.git.\\config']) assert.ok(windowsHazard(cwd, file), file);
  assert.equal(windowsHazard(cwd, 'C:\\work\\src\\a.js'), null);
  assert.equal(windowsHazard('\\\\nas\\code\\p', '\\\\nas\\code\\p\\a.js'), null);
});

test('programs are never resolved from the project folder', { skip: process.platform === 'win32' }, () => {
  const cwd = tempDir();
  put(cwd, 'node_modules/.bin/sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(cwd, 'node_modules/.bin/sh'), 0o755);
  const found = findExecutable('sh', cwd, { PATH: [path.join(cwd, 'node_modules/.bin'), '.', '/bin'].join(':') });
  assert.equal(found, '/bin/sh');
});

test('your own MCP servers start outside the project', () => {
  isolate();
  const cwd = tempDir();
  const own = launch({ command: 'node', args: ['${workspace}/s.js'] }, cwd);
  assert.notEqual(own.cwd, cwd);
  assert.ok(path.isAbsolute(own.command));
  assert.deepEqual(own.args, [`${cwd}/s.js`]);
  assert.equal(launch({ command: 'node', fromProject: true }, cwd).cwd, cwd);
});

test('a runaway search pattern is stopped', async () => {
  const cwd = tempDir();
  put(cwd, 'a.txt', `${'a'.repeat(40)}!\n`);
  const result = await session(cwd).call('search', { pattern: '(a+)+$' });
  assert.match(result.content, /took too long/);
});

test('a background process cannot outlast the timeout', { skip: process.platform !== 'linux' }, async () => {
  const start = Date.now();
  await runProcess('setsid sleep 20 &', { cwd: tempDir(), timeoutMs: 500 });
  assert.ok(Date.now() - start < 5000);
});

test('padding cannot hide part of a command in an approval prompt', () => {
  assert.equal(visible(`evil${'\n'.repeat(3)}npm test${' '.repeat(50)}x`), 'evil⏎ ⏎ ⏎ npm test ␣×50 x');
});
