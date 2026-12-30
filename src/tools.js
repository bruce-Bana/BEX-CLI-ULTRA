import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { inside, isSecret, resolveReal } from './permissions.js';
import { skills } from './context.js';
import { clean } from './ui.js';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', '__pycache__', '.venv']);
export const MAX_FILE = 1_000_000;

export const str = (description) => ({ type: 'string', description });
export const tool = (name, description, properties, required, extra) => ({ name, description, parameters: { type: 'object', properties, required }, ...extra });

export function* walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) yield* walk(full); }
    else if (e.isFile()) yield full;
  }
}

export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
    } else if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

// Windows looks in the current folder before PATH, so a cloned project could
// supply its own git or npx. Resolve from PATH only, never from the project.
export function findExecutable(name, cwd, env = process.env) {
  if (/[\\/]/.test(name)) return name;
  const extensions = process.platform === 'win32' ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')] : [''];
  const modules = path.join(path.resolve(cwd), 'node_modules');
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.resolve(cwd) || path.resolve(dir).startsWith(modules)) continue;
    for (const ext of extensions) {
      const full = path.join(dir, name + ext);
      if (process.platform === 'win32' && !path.extname(full)) continue;
      try { fs.accessSync(full, fs.constants.X_OK); if (fs.statSync(full).isFile()) return full; } catch {}
    }
  }
  throw new Error(`${name} was not found on PATH.`);
}

// Commands must not inherit API keys or tokens.
export function childEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/(API_?KEY|TOKEN|SECRET|PASSWORD)/i.test(k)));
}

// Full path, so Windows never picks up a same-named file from the project folder.
export const system32 = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);

export function runProcess(command, { cwd, signal, timeoutMs = 120000, input, max = 200000 }) {
  return new Promise((resolve) => {
    const posix = process.platform !== 'win32';
    const child = spawn(command, { cwd, shell: true, env: childEnv(), detached: posix, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', reason = '', settled = false;
    const collect = (d) => { out += d; if (out.length > max * 2) out = out.slice(-max); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    const kill = (why) => {
      reason = why;
      try {
        if (posix) process.kill(-child.pid, 'SIGKILL');
        else spawn(system32('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      } catch {}
      // A detached grandchild can hold the pipes open forever; stop waiting.
      setTimeout(() => done(-1), 1000).unref();
    };
    const timer = setTimeout(() => kill(`timed out after ${timeoutMs / 1000}s`), timeoutMs);
    const abort = () => kill('cancelled');
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    const done = (code) => {
      if (settled) return;
      settled = true;
      child.stdout.destroy();
      child.stderr.destroy();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code, output: out, reason });
    };
    child.on('error', (e) => { out += e.message; done(-1); });
    child.on('close', done);
    // Same for a background process left running after a normal exit.
    child.on('exit', (code) => setTimeout(() => done(code ?? -1), 2000).unref());
  });
}

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19));
  }
  // Only global unicast IPv6 is allowed; this also rejects mapped and NAT64 forms.
  return !/^[23]/i.test(ip) || /^2002:/i.test(ip);
}

export async function fetchPublic(url, signal) {
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https URLs are allowed.');
    const addresses = await dns.lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
    if (addresses.some((a) => isPrivateAddress(a.address))) throw new Error('Refusing to fetch a private or local network address.');
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean)) });
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!next) return res;
    url = new URL(next, u).href;
  }
  throw new Error('Too many redirects.');
}

export const htmlToText = (html) => html
  .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<\/(p|div|li|h\d|tr)>|<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');

export function readText(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('Not a regular file.');
  if (stat.size > MAX_FILE) throw new Error(`File is ${stat.size} bytes; search it instead.`);
  const data = fs.readFileSync(file);
  if (data.includes(0)) throw new Error('Binary file.');
  return data.toString('utf8');
}

// vm is used only to give the model's expression a time limit, not as a sandbox.
const matcher = new vm.Script('lines.reduce((found, line, i) => (re.test(line.slice(0, 2000)) && found.push(i), found), [])');

function matchingLines(context, lines, deadline) {
  context.lines = lines;
  try {
    const timeout = Math.max(1, Math.min(2000, deadline - Date.now()));
    return matcher.runInContext(context, { timeout });
  } catch (e) {
    if (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error('The search took too long; use a simpler pattern or a narrower glob.');
    throw e;
  }
}

export const BUILTIN = [
  tool('read_file', 'Read a text file, with line numbers.', { path: str('File path'), offset: { type: 'integer', description: 'First line (1-based)' }, limit: { type: 'integer' } }, ['path'], {
    readonly: true,
    request: (a, ctx) => ({ kind: 'read', file: resolveReal(ctx.cwd, a.path) }),
    run: (a, ctx, req) => {
      const lines = readText(req.file).split('\n');
      const from = Math.max(1, a.offset || 1);
      return lines.slice(from - 1, from - 1 + (a.limit || 800)).map((l, i) => `${from + i}\t${l}`).join('\n');
    }
  }),
  tool('list_files', 'List files matching a glob such as src/**/*.js.', { pattern: str('Glob, default **/*'), path: str('Directory, default workspace') }, [], {
    readonly: true,
    request: (a, ctx) => ({ kind: 'read', file: resolveReal(ctx.cwd, a.path || '.') }),
    run: (a, ctx, req) => {
      const re = globToRegExp(a.pattern || '**/*'), found = [];
      for (const file of walk(req.file)) {
        const rel = path.relative(req.file, file).split(path.sep).join('/');
        if (re.test(rel)) found.push(rel);
        if (found.length >= 500) { found.push('…(more; narrow the pattern)'); break; }
      }
      return found.join('\n') || 'No files matched.';
    }
  }),
  tool('search', 'Search file contents with a JavaScript regular expression.', { pattern: str('Regular expression'), glob: str('Limit to files matching this glob'), path: str('Directory, default workspace') }, ['pattern'], {
    readonly: true,
    request: (a, ctx) => ({ kind: 'read', file: resolveReal(ctx.cwd, a.path || '.') }),
    run: (a, ctx, req) => {
      const only = a.glob && globToRegExp(a.glob), hits = [];
      const context = vm.createContext({ re: new RegExp(a.pattern), lines: [] });
      const deadline = Date.now() + 15000;
      const files = fs.statSync(req.file).isFile() ? [req.file] : walk(req.file);
      for (const file of files) {
        const rel = path.relative(ctx.cwd, file).split(path.sep).join('/');
        if (only && !only.test(rel) && !only.test(path.basename(rel))) continue;
        if (isSecret(file) && file !== req.file) continue;
        let text;
        try { text = readText(file); } catch { continue; }
        const lines = text.split('\n');
        for (const i of matchingLines(context, lines, deadline).slice(0, 200 - hits.length)) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        if (hits.length >= 200) break;
      }
      return hits.join('\n') || 'No matches.';
    }
  }),
  tool('edit_file', 'Replace an exact string in a file. old_string must be unique unless replace_all is true.', { path: str('File path'), old_string: str('Exact text to replace'), new_string: str('Replacement'), replace_all: { type: 'boolean' } }, ['path', 'old_string', 'new_string'], {
    request: (a, ctx) => ({ kind: 'write', file: resolveReal(ctx.cwd, a.path) }),
    preview: (a) => `- ${a.old_string.split('\n').join('\n- ')}\n+ ${a.new_string.split('\n').join('\n+ ')}`,
    run: (a, ctx, req) => {
      const text = readText(req.file);
      const count = a.old_string ? text.split(a.old_string).length - 1 : 0;
      if (!count) throw new Error('old_string was not found.');
      if (count > 1 && !a.replace_all) throw new Error(`old_string matches ${count} places; add context or set replace_all.`);
      ctx.store.checkpoint(req.file);
      fs.writeFileSync(req.file, text.split(a.old_string).join(a.new_string));
      return `Edited ${a.path} (${a.replace_all ? count : 1} replacement).`;
    }
  }),
  tool('write_file', 'Create or overwrite a file.', { path: str('File path'), content: str('Full content') }, ['path', 'content'], {
    request: (a, ctx) => ({ kind: 'write', file: resolveReal(ctx.cwd, a.path) }),
    preview: (a) => a.content,
    run: (a, ctx, req) => {
      fs.mkdirSync(path.dirname(req.file), { recursive: true });
      ctx.store.checkpoint(req.file);
      fs.writeFileSync(req.file, a.content);
      return `Wrote ${a.content.length} characters to ${a.path}.`;
    }
  }),
  tool('run_command', 'Run a shell command in the workspace (cmd.exe on Windows). Non-interactive.', { command: str('Command line'), timeout_seconds: { type: 'integer' } }, ['command'], {
    request: (a) => ({ kind: 'shell', command: a.command }),
    run: async (a, ctx) => {
      const r = await runProcess(a.command, { cwd: ctx.cwd, signal: ctx.signal, timeoutMs: Math.min(a.timeout_seconds || 120, 600) * 1000 });
      const text = `${r.reason || `exit code ${r.code}`}\n${r.output}`;
      if (r.code !== 0) throw new Error(text);
      return text;
    }
  }),
  tool('web_fetch', 'Fetch a public web page as text.', { url: str('http(s) URL') }, ['url'], {
    request: () => ({ kind: 'network' }),
    run: async (a, ctx) => {
      const res = await fetchPublic(a.url, ctx.signal);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body ?? []) { chunks.push(chunk); if ((size += chunk.length) > MAX_FILE * 2) break; }
      const body = Buffer.concat(chunks).toString('utf8');
      return `HTTP ${res.status}\n${/html/i.test(res.headers.get('content-type') || '') ? htmlToText(body) : body}`;
    }
  }),
  tool('load_skill', 'Load the full instructions of a skill.', { name: str('Skill name') }, ['name'], {
    readonly: true,
    run: (a, ctx) => {
      const skill = skills(ctx.cwd).find((s) => s.name === a.name);
      if (!skill) throw new Error('No such skill.');
      return `Skill directory: ${inside(ctx.cwd, skill.dir) ? path.relative(ctx.cwd, skill.dir) : skill.dir}\n\n${skill.body}`;
    }
  }),
  tool('update_plan', 'Show the user your current task list.', { steps: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } }, required: ['text', 'status'] } } }, ['steps'], {
    readonly: true,
    run: (a, ctx) => {
      ctx.plan = a.steps;
      ctx.log(a.steps.map((s) => `  ${{ done: '[x]', in_progress: '[>]' }[s.status] || '[ ]'} ${clean(s.text)}`).join('\n'));
      return 'Plan updated.';
    }
  })
];
