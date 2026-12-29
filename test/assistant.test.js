import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assistantTools, GUIDE } from '../src/assistant.js';
import { runAgent } from '../src/harness.js';

test('the agent edits, undoes and only uses the desktop with approval', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'as-')));
  fs.writeFileSync(path.join(root, 'a'), 'old');
  const used = [], asked = [];
  const replies = [{ tool: 'write_file', args: { path: 'a', content: 'new' } }, { tool: 'undo_last_change' },
    { tool: 'desktop', args: { request: 'open mail' } }, { done: true }, { done: true, summary: 'ok' }];
  await runAgent({ model: async () => JSON.stringify(replies.shift()), tools: assistantTools({ root, desktop: async r => used.push(r) }),
    goal: 'g', root, instructions: GUIDE, permissions: { mode: () => 'ask', autoEdit: () => true, approve: async m => { asked.push(m); return false; } } });
  assert.equal(fs.readFileSync(path.join(root, 'a'), 'utf8'), 'old');
  assert.equal(asked.length, 1);
  assert.deepEqual(used, []);
});
