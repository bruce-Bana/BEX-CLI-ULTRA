import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

test('package metadata is valid and uses ESM', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.scripts?.start, 'start script should exist');
});

test('entry point exists and parses', () => {
  const entry = path.join(root, 'index.js');
  assert.ok(fs.existsSync(entry), 'index.js should exist');
  const source = fs.readFileSync(entry, 'utf8');
  assert.match(source, /handleInput/);
  assert.match(source, /\/task/);
  assert.match(source, /\/checkpoint/);
  assert.match(source, /\/permissions/);
  assert.match(source, /approveShellCommand/);
});

test('startup check and Gemini API key validator are present', () => {
  const entry = path.join(root, 'index.js');
  const source = fs.readFileSync(entry, 'utf8');
  assert.match(source, /validateGeminiApiKey/);
  assert.match(source, /checkGeminiApiKeyOnStartup/);
  assert.match(source, /aistudio\.google\.com/);

  const doctor = fs.readFileSync(path.join(root, 'doctor.js'), 'utf8');
  assert.match(doctor, /aistudio\.google\.com/);
  assert.match(doctor, /AIza/);
});

test('installer and launcher exist', () => {
  assert.ok(fs.existsSync(path.join(root, 'install.bat')));
  assert.ok(fs.existsSync(path.join(root, 'run.bat')));
});

test('agent profiles and skills are present', () => {
  assert.ok(fs.existsSync(path.join(root, 'AGENTS.md')));
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /BEX/ || /code/);
  assert.ok(fs.existsSync(path.join(root, '.bex', 'agents', 'code-reviewer.md')));
  assert.ok(fs.existsSync(path.join(root, '.bex', 'skills', 'code-review', 'SKILL.md')));
});

test('secret files are ignored', () => {
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /\.env/);
  assert.match(ignore, /node_modules/);
});
