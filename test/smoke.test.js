import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.join(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('the entry point runs', () => {
  const version = execFileSync(process.execPath, [path.join(root, 'index.js'), '--version'], { encoding: 'utf8' }).trim();
  assert.equal(version, JSON.parse(read('package.json')).version);
});

test('everything the package needs is published and present', () => {
  for (const file of JSON.parse(read('package.json')).files) assert.ok(fs.existsSync(path.join(root, file)), file);
  for (const file of ['install.bat', 'run.bat', 'AGENTS.md', '.bex/agents/code-reviewer.md', '.bex/skills/code-review/SKILL.md']) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
});

test('secret files are ignored', () => {
  assert.match(read('.gitignore'), /^\.env$/m);
  assert.match(read('.gitignore'), /node_modules/);
});
