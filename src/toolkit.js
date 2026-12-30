// Purpose-built tools: project, git, files, memory, images, web, browser, desktop and tests.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveReal, isSecret } from './permissions.js';
import { MAX_FILE, childEnv, fetchPublic, findExecutable, htmlToText, runProcess, str, system32, tool, walk } from './tools.js';
import * as desktop from './desktop.js';

const exec = promisify(execFile);
const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const TEST_SCRIPTS = ['test', 'check', 'lint', 'typecheck'];

export function hasTests(cwd) {
  try { return Boolean(JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts?.test); }
  catch { return false; }
}

export function imagePart(file) {
  const mime = IMAGE[path.extname(file).toLowerCase()];
  if (!mime || isSecret(file)) throw new Error('Use a png, jpg, webp or gif file.');
  if (fs.statSync(file).size > 8_000_000) throw new Error('Image is larger than 8 MB.');
  return { mime, data: fs.readFileSync(file).toString('base64') };
}

export function parseSearch(html) {
  return [...html.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].slice(0, 8).map(([, href, title]) => {
    let url = href.match(/uddg=([^&"]+)/)?.[1] || href;
    try { url = decodeURIComponent(url); } catch {}
    return `${htmlToText(title).trim()}\n${url}`;
  });
}

const read = (a, ctx) => ({ kind: 'read', file: resolveReal(ctx.cwd, a.path || '.') });
const write = (ctx, p) => ({ kind: 'write', file: resolveReal(ctx.cwd, p) });
const webUrl = (value) => { if (!/^https?:\/\//i.test(value || '')) throw new Error('Only http(s) URLs.'); return value; };

// A repository's own settings can name programs for git to run. Switch off what
// can be switched off, and ask before running with what cannot.
const SAFE_GIT = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
  '-c', 'log.showSignature=false', '-c', 'safe.bareRepository=explicit'];
// No protocol is allowed, so a partial clone cannot fetch (and run a transport).
const gitEnv = () => ({ ...childEnv(), GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' });

export function riskyGitConfig(cwd) {
  let out;
  try {
    out = execFileSync(findExecutable('git', cwd), [...SAFE_GIT, 'config', '--show-scope', '--includes', '--name-only', '--list'],
      { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return []; }
  return out.split('\n').map((line) => line.split('\t'))
    .filter(([scope, key]) => (scope === 'local' || scope === 'worktree') && /^(filter\..*\.(clean|smudge|process)|core\.worktree)$/i.test(key))
    .map(([, key]) => key);
}

async function git(cwd, args) {
  const { stdout } = await exec(findExecutable('git', cwd), [...SAFE_GIT, ...args], { cwd, env: gitEnv(), maxBuffer: 5e6 });
  return stdout;
}

async function diff(cwd) {
  const base = await git(cwd, ['rev-parse', '-q', '--verify', 'HEAD']).then(() => 'HEAD', () => '--cached');
  const options = ['--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all', '--relative'];
  const names = (await git(cwd, ['diff', base, '--name-only', '-z', ...options])).split('\0').filter(Boolean);
  const shown = names.filter((n) => !isSecret(n)).slice(0, 300);
  const text = shown.length ? await git(cwd, ['diff', base, ...options, '--', ...shown.map((n) => `:(literal)${n}`)]) : '';
  const hidden = names.length - shown.length;
  return `${text || '(nothing)'}${hidden ? `\n[${hidden} secret or excess file(s) not shown]` : ''}`;
}

let page, browser;
async function getPage() {
  if (!page || page.isClosed()) {
    const { default: puppeteer } = await import('puppeteer');
    browser ??= await puppeteer.launch({ headless: false });
    page = await browser.newPage();
  }
  return page;
}
export async function closeBrowser() {
  await browser?.close().catch(() => {});
  browser = page = undefined;
}

const has = (name) => { try { import.meta.resolve(name); return true; } catch { return false; } };

function opener(target) {
  // rundll32 hands the target to the default application without a command shell.
  if (process.platform === 'win32') return [system32('rundll32.exe'), ['url.dll,FileProtocolHandler', target]];
  return [process.platform === 'darwin' ? 'open' : 'xdg-open', [target]];
}

const TOOLS = [
  tool('project_summary', 'Count the files in the project by type.', {}, [], {
    readonly: true,
    run: (a, ctx) => {
      const types = {};
      let total = 0;
      for (const file of walk(ctx.cwd)) { const ext = path.extname(file) || '(none)'; types[ext] = (types[ext] || 0) + 1; if (++total >= 5000) break; }
      return `${total} files\n${Object.entries(types).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k}: ${v}`).join('\n')}`;
    }
  }),
  tool('git', 'Inspect the repository: status, log or uncommitted diff.', { action: { type: 'string', enum: ['status', 'log', 'diff'] }, count: { type: 'integer' } }, ['action'], {
    readonly: true,
    request: (a, ctx) => {
      const keys = riskyGitConfig(ctx.cwd);
      return keys.length ? { kind: 'shell', command: `git ${a.action} (this repository's config runs programs: ${keys.join(', ')})` } : [];
    },
    run: async (a, ctx) => {
      if (a.action === 'status') return (await git(ctx.cwd, ['status', '--short', '--branch', '--ignore-submodules=all'])) || '(nothing)';
      if (a.action === 'log') return (await git(ctx.cwd, ['log', '--oneline', '--no-show-signature', `-${Math.min(parseInt(a.count, 10) || 10, 100)}`])) || '(nothing)';
      return diff(ctx.cwd);
    }
  }),
  tool('append_file', 'Append text to a file.', { path: str('File path'), content: str('Text') }, ['path', 'content'], {
    request: (a, ctx) => write(ctx, a.path),
    preview: (a) => a.content,
    run: (a, ctx, req) => {
      fs.mkdirSync(path.dirname(req.file), { recursive: true });
      ctx.store.checkpoint(req.file);
      fs.appendFileSync(req.file, String(a.content));
      return `Appended to ${a.path}.`;
    }
  }),
  tool('move_file', 'Move or rename a file. The destination must not exist.', { from: str('Current path'), to: str('New path') }, ['from', 'to'], {
    request: (a, ctx) => [write(ctx, a.from), write(ctx, a.to)],
    run: (a, ctx, from, to) => {
      if (!fs.statSync(from.file).isFile()) throw new Error('Only files can be moved.');
      if (fs.existsSync(to.file)) throw new Error('Destination already exists.');
      fs.mkdirSync(path.dirname(to.file), { recursive: true });
      ctx.store.checkpoint(from.file, to.file);
      fs.renameSync(from.file, to.file);
      return `Moved ${a.from} to ${a.to}.`;
    }
  }),
  tool('delete_file', 'Delete one file (it can be undone).', { path: str('File path') }, ['path'], {
    request: (a, ctx) => write(ctx, a.path),
    run: (a, ctx, req) => {
      if (!fs.statSync(req.file).isFile()) throw new Error('Only files can be deleted.');
      ctx.store.checkpoint(req.file);
      fs.unlinkSync(req.file);
      return `Deleted ${a.path}.`;
    }
  }),
  tool('undo_last_change', 'Revert the most recent file change made by BEX.', {}, [], {
    request: (a, ctx) => {
      const log = ctx.store.checkpoints();
      return log.filter((e) => e.group === log.at(-1).group).map((e) => ({ kind: 'write', file: resolveReal(ctx.cwd, e.file) }));
    },
    run: (a, ctx) => {
      const reverted = ctx.store.undo();
      if (!reverted) throw new Error('Nothing to undo.');
      return `Reverted ${reverted.map((e) => path.relative(ctx.cwd, e.file)).join(', ')}.`;
    }
  }),
  tool('remember', 'Save a fact the user asked you to remember to BEX-MEMORY.md.', { fact: str('One line') }, ['fact'], {
    request: (a, ctx) => write(ctx, 'BEX-MEMORY.md'),
    quiet: true,
    run: (a, ctx, req) => {
      ctx.store.checkpoint(req.file);
      fs.appendFileSync(req.file, `- ${String(a.fact).replace(/\s+/g, ' ')}\n`);
      return 'Saved to BEX-MEMORY.md.';
    }
  }),
  tool('view_image', 'Look at an image file.', { path: str('Image path') }, ['path'], {
    request: read,
    run: (a, ctx, req) => { ctx.images.push(imagePart(req.file)); return 'Image attached.'; }
  }),
  tool('run_tests', 'Run a package.json verification script.', { script: { type: 'string', enum: TEST_SCRIPTS } }, [], {
    verifies: true,
    request: (a) => ({ kind: 'shell', command: !a.script || a.script === 'test' ? 'npm test' : `npm run ${a.script}` }),
    preview: (a, ctx) => {
      const scripts = JSON.parse(fs.readFileSync(path.join(ctx.cwd, 'package.json'), 'utf8')).scripts ?? {};
      const name = a.script || 'test';
      return [`pre${name}`, name, `post${name}`].filter((n) => scripts[n]).map((n) => `package.json ${n}: ${scripts[n]}`).join('\n');
    },
    run: async (a, ctx, req) => {
      if (a.script && !TEST_SCRIPTS.includes(a.script)) throw new Error('Unsupported script.');
      const r = await runProcess(req.command, { cwd: ctx.cwd, signal: ctx.signal, timeoutMs: 600000 });
      const text = `${r.reason || `exit code ${r.code}`}\n${r.output}`;
      if (r.code !== 0) throw new Error(text);
      return text;
    }
  }),
  tool('web_search', 'Search the web. Returns titles and links; read pages with web_fetch.', { query: str('Search words') }, ['query'], {
    request: () => ({ kind: 'network' }),
    run: async (a, ctx) => {
      const res = await fetchPublic(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(a.query)}`, ctx.signal);
      const hits = parseSearch(await res.text());
      if (!hits.length) throw new Error('Search returned no readable results (it may be blocking automated requests).');
      return hits.join('\n');
    }
  }),
  tool('download', 'Download a public URL into a new file.', { url: str('http(s) URL'), path: str('Save as') }, ['url', 'path'], {
    request: (a, ctx) => [{ kind: 'network' }, write(ctx, a.path)],
    run: async (a, ctx, net, to) => {
      if (fs.existsSync(to.file)) throw new Error('File already exists.');
      const res = await fetchPublic(webUrl(a.url), ctx.signal);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body ?? []) {
        chunks.push(chunk);
        if ((size += chunk.length) > 100 * MAX_FILE) throw new Error('Download is larger than 100 MB.');
      }
      fs.mkdirSync(path.dirname(to.file), { recursive: true });
      ctx.store.checkpoint(to.file);
      fs.writeFileSync(to.file, Buffer.concat(chunks), { flag: 'wx' });
      return `Saved ${a.path} (${size} bytes).`;
    }
  }),
  tool('open', 'Open a URL or a workspace file with the system default application.', { target: str('http(s) URL or file path') }, ['target'], {
    // Opening a file can execute it, so this is treated like a command.
    request: (a, ctx) => ({ kind: 'shell', command: `open ${/^https?:\/\//i.test(a.target) ? new URL(a.target).href : resolveReal(ctx.cwd, a.target)}` }),
    run: async (a, ctx, req) => {
      const [command, args] = opener(req.command.slice(5));
      await new Promise((resolve, reject) => {
        const child = spawnDetached(command, args, ctx.cwd);
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      return 'Opened.';
    }
  })
];

function spawnDetached(command, args, cwd) {
  const child = execFile(command, args, { cwd, env: childEnv() }, () => {});
  child.unref();
  return child;
}

const BROWSER = [
  tool('browser_visit', 'Open a page in a real browser window.', { url: str('http(s) URL') }, ['url'], {
    request: () => ({ kind: 'network' }),
    run: async (a) => { await (await getPage()).goto(webUrl(a.url), { waitUntil: 'domcontentloaded' }); return `Visited ${a.url}`; }
  }),
  tool('browser_read', 'Read the text of the current browser page.', {}, [], {
    run: async () => htmlToText(await (await getPage()).content())
  }),
  tool('browser_click', 'Click an element.', { selector: str('CSS selector') }, ['selector'], {
    request: () => ({ kind: 'network' }),
    run: async (a) => { await (await getPage()).click(a.selector); return 'Clicked.'; }
  }),
  tool('browser_type', 'Type into an element.', { selector: str('CSS selector'), text: str('Text') }, ['selector', 'text'], {
    request: () => ({ kind: 'network' }),
    run: async (a) => { await (await getPage()).type(a.selector, String(a.text)); return 'Typed.'; }
  }),
  tool('browser_screenshot', 'Save a screenshot of the browser page.', { path: str('PNG file') }, [], {
    request: (a, ctx) => write(ctx, a.path || 'screen.png'),
    run: async (a, ctx, req) => { ctx.store.checkpoint(req.file); await (await getPage()).screenshot({ path: req.file }); return 'Screenshot saved.'; }
  })
];

const DESKTOP = tool('desktop', 'Control this computer’s screen for work that needs another application. Screenshots may go to the AI provider.', { request: str('What to do on screen') }, ['request'], {
  request: () => ({ kind: 'desktop' }),
  run: async (a) => {
    const code = await desktop.runDesktop(String(a.request));
    if (code) throw new Error(`Opensky exited with code ${code}.`);
    return 'Opensky finished.';
  }
});

// Optional tools are only offered to the model when they can actually run.
export const extraTools = () => [...TOOLS, ...(has('puppeteer') ? BROWSER : []), ...(desktop.installed() ? [DESKTOP] : [])];
