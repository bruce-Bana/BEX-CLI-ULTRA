import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDesktop, openskyEnv } from '../src/desktop.js';

test('passes the request as one argument and keeps other keys private', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'opensky-cli.js'), 'process.exit(process.argv[2] === "open the downloads folder; rm x" && !process.env.GOOGLE_API_KEY ? 0 : 1)');
  assert.equal(await runDesktop('open the downloads folder; rm x', { env: { OPENSKY_DIR: dir, PATH: process.env.PATH, GOOGLE_API_KEY: 'k' } }), 0);
  await assert.rejects(runDesktop('--help', { env: { OPENSKY_DIR: dir } }), /Usage/);
  await assert.rejects(runDesktop('x', { env: { OPENSKY_DIR: path.join(dir, 'none') } }), /setup/);
  assert.deepEqual(openskyEnv({ OPENROUTER_API_KEY: 'a', DEEPSEEK_API_KEY: 'b' }), { OPENROUTER_API_KEY: 'a' });
});
