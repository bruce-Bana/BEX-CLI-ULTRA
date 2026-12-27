import fs from 'node:fs/promises';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safePath, isSecretPath, isDangerousCommand, cleanEnv } from './safety.js';
import { saveCheckpoint } from './checkpoints.js';
import { readSkill } from './context.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

async function shell(command, cwd) {
  try {
    const { stdout, stderr } = await execAsync(command, { cwd, env: cleanEnv(), timeout: 120000, maxBuffer: 5 * 1024 * 1024, windowsHide: true });
    return `exit 0\n${stdout}${stderr}`;
  } catch (e) {
    throw new Error(`exit ${e.code ?? 'unknown'}\n${e.stdout || ''}${e.stderr || e.message}`);
  }
}

async function* walk(root, dir = root) {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    const rel = path.relative(root, full);
    if (item.name === 'node_modules' || isSecretPath(rel)) continue;
    if (item.isDirectory()) yield* walk(root, full);
    else if (item.isFile()) yield { full, rel };
  }
}

/** kind: read (free) | edit (file change) | exec (shell) | net (outbound request) */
export function createTools({ root, checkpointDir = path.join(root, '.bex', 'checkpoints') }) {
  const backup = async (file) => { try { await saveCheckpoint(checkpointDir, file); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  return {
    list_files: { kind: 'read', args: '{"path":"."}', run: async ({ path: p = '.' }) =>
      (await fs.readdir(safePath(root, p), { withFileTypes: true })).map(i => i.name + (i.isDirectory() ? '/' : '')).join('\n') },
    read_file: { kind: 'read', args: '{"path":"file","offset":0}', run: async ({ path: p, offset = 0 }) =>
      (await fs.readFile(safePath(root, p), 'utf8')).slice(Number(offset) || 0) },
    search: { kind: 'read', args: '{"text":"literal text"}', run: async ({ text }) => {
      if (!text) throw new Error('text is required');
      const hits = [];
      for await (const { full, rel } of walk(root)) {
        if ((await fs.stat(full)).size > 500000) continue;
        (await fs.readFile(full, 'utf8')).split('\n').forEach((line, i) => { if (line.includes(text)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`); });
        if (hits.length >= 100) break;
      }
      return hits.slice(0, 100).join('\n') || 'No matches';
    } },
    git_diff: { kind: 'read', args: '{}', run: async () =>
      (await execFileAsync('git', ['diff', '--no-ext-diff', '--no-textconv', '--', '.', ':(exclude,glob)**/.env*'], { cwd: root, env: cleanEnv(), maxBuffer: 5 * 1024 * 1024 })).stdout || 'No changes' },
    use_skill: { kind: 'read', args: '{"name":"skill-name"}', run: async ({ name }) => readSkill(root, name) },
    write_file: { kind: 'edit', args: '{"path":"file","content":"full text"}', run: async ({ path: p, content }) => {
      if (typeof content !== 'string') throw new Error('content must be a string');
      const file = safePath(root, p, { write: true });
      await backup(file);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
      return `Wrote ${p} (${content.length} chars)`;
    } },
    edit_file: { kind: 'edit', args: '{"path":"file","old":"exact unique text","new":"replacement"}', run: async ({ path: p, old, new: next }) => {
      if (!old || typeof next !== 'string') throw new Error('old and new are required');
      const file = safePath(root, p, { write: true });
      const source = await fs.readFile(file, 'utf8');
      const count = source.split(old).length - 1;
      if (count !== 1) throw new Error(`old must match exactly once; matched ${count}`);
      await backup(file);
      await fs.writeFile(file, source.replace(old, () => next));
      return `Edited ${p}`;
    } },
    delete_file: { kind: 'edit', args: '{"path":"file"}', run: async ({ path: p }) => {
      const file = safePath(root, p, { write: true });
      await backup(file);
      await fs.unlink(file);
      return `Deleted ${p} (checkpoint saved)`;
    } },
    run_tests: { kind: 'exec', verifies: true, args: '{"script":"test|check|lint|typecheck"}', run: async ({ script = 'test' }) => {
      if (!['test', 'check', 'lint', 'typecheck'].includes(script)) throw new Error('Unsupported script');
      return shell(script === 'test' ? 'npm test' : `npm run ${script}`, root);
    } },
    run_command: { kind: 'exec', args: '{"command":"shell command"}', run: async ({ command }) => {
      if (!command) throw new Error('command is required');
      return shell(command, root);
    } },
    fetch_url: { kind: 'net', args: '{"url":"https://..."}', run: async ({ url }) => {
      if (!/^https?:\/\//i.test(url || '')) throw new Error('Only http(s) URLs');
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      return `HTTP ${res.status}\n${await res.text()}`;
    } },
  };
}

/** The single permission gate every agent tool call passes through. */
export async function authorize(tool, name, args, { mode, autoEdit, approve }) {
  if (tool.kind === 'read') return true;
  if (mode() === 'readonly') return false;
  if (name === 'run_command' && isDangerousCommand(args.command)) return false;
  if (mode() === 'trusted' || (tool.kind === 'edit' && autoEdit())) return true;
  return approve(`${name} ${JSON.stringify(args).slice(0, 1500)}`);
}
