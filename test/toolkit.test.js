import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolkit } from '../src/toolkit.js';

test('file, memory and code tools work and stay inside the project', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tk-')));
  const t = toolkit({ root });
  await t.append_file.run({ path: 'a.js', content: 'x' });
  await t.move_file.run({ from: 'a.js', to: 'src/b.js' });
  assert.equal(await t.find_files.run({ pattern: '**/*.js' }), 'src/b.js');
  await t.remember.run({ fact: 'uses tabs' });
  assert.match(fs.readFileSync(path.join(root, 'BEX-MEMORY.md'), 'utf8'), /uses tabs/);
  assert.equal(await t.run_js.run({ code: '1+2' }), '3');
  await assert.rejects(t.move_file.run({ from: 'src/b.js', to: '../out' }));
  await assert.rejects(t.download.run({ url: 'file:///etc/passwd', path: 'p' }), /http/);
});

test('search results are parsed and blocked pages are reported', async () => {
  const page = '<a class="result__a" href="//d.example/l/?uddg=https%3A%2F%2Fexample.com&rut=1">Hi <b>there</b></a>';
  const search = (body) => toolkit({ root: os.tmpdir(), fetcher: async () => new Response(body) }).web_search.run({ query: 'q' });
  assert.equal(await search(page), 'Hi there\nhttps://example.com');
  await assert.rejects(search('<html>captcha</html>'), /no readable results/);
});

test('glob patterns match nested and top-level files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-'));
  fs.mkdirSync(path.join(root, 'd'));
  for (const f of ['a.js', 'd/b.js', 'axjs']) fs.writeFileSync(path.join(root, f), '');
  const found = async (pattern) => (await toolkit({ root }).find_files.run({ pattern })).split('\n').sort();
  assert.deepEqual(await found('**/*.js'), ['a.js', 'd/b.js']);
  assert.deepEqual(await found('*.js'), ['a.js']);
});
