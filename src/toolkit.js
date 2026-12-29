// One purpose-built tool per BEX ability. kind decides permission: read | edit | exec | net.
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safePath, isSecretPath, cleanEnv } from './safety.js';
import { saveCheckpoint } from './checkpoints.js';

const exec = promisify(execFile);
const text = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ').trim();
// Own glob matcher: path.matchesGlob is missing on Node 20.
const globToRegExp = (glob) => new RegExp('^' + String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*\*\/|\*\*|\*|\?/g, m => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m]) + '$');
const url = (value) => { if (!/^https?:\/\//i.test(value || '')) throw new Error('Only http(s) URLs'); return value; };

export function toolkit({ root, getPage, mcpServers = () => ({}), mcpHeaders = () => ({}), openItem, attachImage, fetcher = fetch }) {
  const checkpoints = path.join(root, '.bex', 'checkpoints');
  const at = (p, write = false) => safePath(root, p, { write });
  const git = async (...args) => (await exec('git', args, { cwd: root, env: cleanEnv(), maxBuffer: 5e6 })).stdout || '(nothing)';
  const tool = (kind, args, run) => ({ kind, args, run });
  const server = (name) => { const base = mcpServers()[name]; if (!base) throw new Error(`Unknown MCP server: ${name}`); return base; };
  const files = async (dir = root, out = []) => {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name), rel = path.relative(root, full).split(path.sep).join('/');
      if (item.name === 'node_modules' || isSecretPath(rel) || out.length >= 2000) continue;
      if (item.isDirectory()) await files(full, out); else out.push(rel);
    }
    return out;
  };

  return {
    find_files: tool('read', '{"pattern":"**/*.js"}', async ({ pattern = '**' }) => (await files()).filter(f => globToRegExp(pattern).test(f)).join('\n') || 'No files'),
    project_summary: tool('read', '{}', async () => {
      const list = await files(), types = {};
      for (const f of list) { const e = path.extname(f) || '(none)'; types[e] = (types[e] || 0) + 1; }
      return `${list.length} files\n${Object.entries(types).map(([k, v]) => `${k}: ${v}`).join('\n')}`;
    }),
    git_status: tool('read', '{}', async () => git('status', '--short', '--branch')),
    git_log: tool('read', '{"count":10}', async ({ count }) => git('log', '--oneline', `-${parseInt(count, 10) || 10}`)),
    append_file: tool('edit', '{"path":"file","content":"text"}', async ({ path: p, content }) => {
      const file = at(p, true);
      await saveCheckpoint(checkpoints, file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await fs.appendFile(file, String(content ?? ''));
      return `Appended to ${p}`;
    }),
    move_file: tool('edit', '{"from":"old","to":"new"}', async ({ from, to }) => {
      const source = at(from, true), target = at(to, true);
      if (await fs.stat(target).catch(() => null)) throw new Error('Destination already exists');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(source, target);
      return `Moved ${from} to ${to}`;
    }),
    remember: tool('edit', '{"fact":"something the user asked you to remember"}', async ({ fact }) => {
      await fs.appendFile(at('BEX-MEMORY.md', true), `- ${String(fact).replace(/\s+/g, ' ')}\n`);
      return 'Saved to BEX-MEMORY.md';
    }),
    view_image: tool('net', '{"path":"picture.png"}', async ({ path: p }) => attachImage(at(p))),
    web_search: tool('net', '{"query":"words"}', async ({ query }) => {
      const res = await fetcher(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query || '')}`, { signal: AbortSignal.timeout(20000) });
      const html = await res.text();
      const hits = [...html.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].slice(0, 8)
        .map(([, href, title]) => `${text(title)}\n${decodeURIComponent(href.match(/uddg=([^&]+)/)?.[1] || href)}`);
      if (!hits.length) throw new Error('Search returned no readable results (it may be blocking automated requests)');
      return hits.join('\n');
    }),
    download: tool('net', '{"url":"https://...","path":"save-as"}', async ({ url: from, path: p }) => {
      const file = at(p, true);
      if (await fs.stat(file).catch(() => null)) throw new Error('File already exists');
      const res = await fetcher(url(from), { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
      return `Saved ${p}`;
    }),
    open: tool('exec', '{"target":"url or file"}', async ({ target }) => { await openItem(/^https?:\/\//i.test(target) ? target : at(target)); return 'Opened'; }),
    run_js: tool('exec', '{"code":"1+2"}', async ({ code }) => String(vm.runInNewContext(String(code), {}, { timeout: 2000 }))),
    browser_visit: tool('net', '{"url":"https://..."}', async ({ url: to }) => { const page = await getPage(); await page.goto(url(to), { waitUntil: 'domcontentloaded' }); return `Visited ${to}`; }),
    browser_read: tool('read', '{}', async () => text(await (await getPage()).content())),
    browser_click: tool('net', '{"selector":"css"}', async ({ selector }) => { await (await getPage()).click(selector); return 'Clicked'; }),
    browser_type: tool('net', '{"selector":"css","text":"words"}', async ({ selector, text: words }) => { await (await getPage()).type(selector, String(words)); return 'Typed'; }),
    browser_screenshot: tool('edit', '{"path":"shot.png"}', async ({ path: p = 'screen.png' }) => { await (await getPage()).screenshot({ path: at(p, true) }); return `Saved ${p}`; }),
    mcp_tools: tool('read', '{}', async () => {
      const out = [];
      for (const [name, base] of Object.entries(mcpServers())) {
        try { out.push(`${name}: ${await (await fetcher(`${base}/tools`, { headers: mcpHeaders(name), signal: AbortSignal.timeout(10000) })).text()}`); }
        catch (e) { out.push(`${name}: unreachable (${e.message})`); }
      }
      return out.join('\n') || 'No MCP servers';
    }),
    mcp_call: tool('exec', '{"server":"name","tool":"name","arguments":[]}', async ({ server: name, tool: action, arguments: list = [] }) => {
      const res = await fetcher(`${server(name)}/tools/${encodeURIComponent(action)}`, { method: 'POST', signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/json', ...mcpHeaders(name) }, body: JSON.stringify({ arguments: list }) });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${body}`);
      return body;
    }),
  };
}
