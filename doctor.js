#!/usr/bin/env node
// Local setup check. Never prints key values.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, loadEnv, userDir } from './src/config.js';
import { PROVIDERS, configured } from './src/providers.js';
import * as desktop from './src/desktop.js';
import { findExecutable } from './src/tools.js';

const cwd = process.cwd();
const ok = (s) => console.log(`[OK]   ${s}`);
const warn = (s) => console.log(`[WARN] ${s}`);
const fail = (s) => { console.log(`[FAIL] ${s}`); process.exitCode = 1; };
const has = (name) => { try { import.meta.resolve(name); return true; } catch { return false; } };

console.log(`\nBEX CLI ULTRA diagnostics (${process.platform}, Node ${process.version})`);
if (Number(process.versions.node.split('.')[0]) >= 22) ok('Node.js 22+'); else fail('Node.js 22 or newer is required');
if (has('@modelcontextprotocol/client')) ok('MCP client installed'); else fail('Dependencies missing: run npm install');

try { execFileSync(findExecutable('git', cwd), ['--version'], { stdio: 'ignore' }); ok('git found'); } catch { warn('git not found: the git tool and /review will not work'); }

loadEnv(cwd);
const keys = configured();
if (keys.length) ok(`Keys configured for: ${keys.join(', ')}`);
else warn(`No API key. Set one of ${Object.values(PROVIDERS).map((p) => p.key).filter(Boolean).join(', ')} or use --provider ollama`);

try {
  const config = loadConfig(cwd);
  ok(`Config loaded (mode ${config.permissions}, provider ${config.provider})`);
  if (config.untrusted.length) warn(`Project ${config.untrusted.join(', ')} ignored until /trust`);
} catch (e) { fail(e.message); }

ok(`User folder: ${userDir()}`);
if (has('puppeteer')) ok('Browser tools available'); else warn('Browser tools off (optional: npm install puppeteer)');
if (desktop.installed()) ok('Desktop control (Opensky) installed'); else warn('Desktop control off (optional: /desktop setup)');
if (fs.existsSync(path.join(cwd, '.env'))) {
  let ignored = false;
  try { execFileSync(findExecutable('git', cwd), ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', 'check-ignore', '-q', '.env'], { cwd, stdio: 'ignore' }); ignored = true; } catch {}
  if (ignored) ok('.env is ignored by git'); else warn('.env is not ignored by git; do not commit it');
}
