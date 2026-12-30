import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

export const userDir = () => process.env.BEX_HOME || path.join(os.homedir(), '.bex');

const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

export function readJson(file) {
  const text = readText(file);
  if (text === null) return {};
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`Invalid JSON in ${file}: ${e.message}`); }
}

// A project's .env travels with the repository, so it may only pick models.
// A key from it could send your conversation to someone else's account, and a
// base URL could steal your own key.
const PROJECT_ENV = /^(BEX_PROVIDER|BEX_([A-Z]+_)?MODEL|BEX_MAX_AGENT_STEPS)$/;

export function loadEnv(cwd) {
  const apply = (file, filter) => {
    const text = readText(file);
    if (text === null) return;
    for (const [k, v] of Object.entries(parseEnv(text))) {
      if (v && !process.env[k] && (!filter || filter.test(k))) process.env[k] = v;
    }
  };
  apply(path.join(userDir(), '.env'));
  apply(path.join(os.homedir(), '.bex.env'));
  apply(path.join(import.meta.dirname, '..', '.env')); // the .env beside BEX itself
  apply(path.join(cwd, '.env'), PROJECT_ENV);
}

const DEFAULTS = { provider: 'auto', permissions: 'auto', maxSteps: 40, maxOutputChars: 30000, contextChars: 600000 };

// Settings that run programs or loosen safety. From a project they apply only after /trust.
const SENSITIVE = ['hooks', 'mcpServers', 'allow', 'permissions'];

export function projectSensitive(cwd) {
  const project = readJson(path.join(cwd, '.bex', 'config.json'));
  const mcp = readJson(path.join(cwd, '.mcp.json'));
  const picked = {};
  for (const key of SENSITIVE) if (project[key] !== undefined) picked[key] = project[key];
  if (mcp.mcpServers) picked.mcpServers = { ...mcp.mcpServers, ...picked.mcpServers };
  // A hooks object without commands (the 1.x default file) is not sensitive.
  if (picked.hooks && !Object.values(picked.hooks).some(Array.isArray)) delete picked.hooks;
  if (picked.permissions === 'ask') delete picked.permissions;
  if (picked.permissions === 'readonly') delete picked.permissions;
  return picked;
}

const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const trustFile = () => path.join(userDir(), 'trusted.json');
const trustKey = (cwd) => fs.realpathSync(cwd);

export function isTrusted(cwd) {
  return readJson(trustFile())[trustKey(cwd)] === fingerprint(projectSensitive(cwd));
}

export function trust(cwd) {
  const all = readJson(trustFile());
  all[trustKey(cwd)] = fingerprint(projectSensitive(cwd));
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(trustFile(), JSON.stringify(all, null, 2));
}

export function loadConfig(cwd) {
  const user = readJson(path.join(userDir(), 'config.json'));
  const project = readJson(path.join(cwd, '.bex', 'config.json'));
  const safeProject = Object.fromEntries(Object.entries(project).filter(([k]) => !SENSITIVE.includes(k)));
  const config = { ...DEFAULTS, ...user, ...safeProject };
  const sensitive = projectSensitive(cwd);
  config.untrusted = [];
  if (Object.keys(sensitive).length) {
    if (isTrusted(cwd)) {
      const fromProject = Object.entries(sensitive.mcpServers ?? {}).map(([name, s]) => [name, { ...s, fromProject: true }]);
      Object.assign(config, sensitive, { mcpServers: { ...user.mcpServers, ...Object.fromEntries(fromProject) } });
    }
    else {
      config.untrusted = Object.keys(sensitive);
    }
  }
  // Tightening is always safe to honour.
  if (['ask', 'readonly'].includes(project.permissions) && config.permissions !== 'readonly') config.permissions = project.permissions;
  if (Number(process.env.BEX_MAX_AGENT_STEPS) > 0) config.maxSteps = Number(process.env.BEX_MAX_AGENT_STEPS);
  if (process.env.BEX_PROVIDER) config.provider = process.env.BEX_PROVIDER;
  return config;
}
