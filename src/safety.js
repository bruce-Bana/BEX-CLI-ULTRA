import fs from 'node:fs';
import path from 'node:path';

const SECRET = /(^|\/)(\.env(\.(?!example$)[^/]*)?|\.bex\.env|\.npmrc|\.ssh|\.git)(\/|$)|\.(pem|key)$|(^|\/)id_(rsa|ed25519)/i;

export function isSecretPath(relative) {
  return SECRET.test(relative.split(path.sep).join('/'));
}

/** Resolve a model-supplied path: inside the workspace (symlinks followed), never a secret. */
export function safePath(root, input, { write = false } = {}) {
  if (typeof input !== 'string' || !input) throw new Error('path is required');
  const realRoot = fs.realpathSync(root);
  let existing = path.resolve(realRoot, input);
  const rest = [];
  // Walk up to the nearest entry that exists; lstat so dangling symlinks are caught.
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const full = path.join(fs.realpathSync(existing), ...rest);
  const relative = path.relative(realRoot, full);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Path is outside the workspace');
  if (isSecretPath(relative)) throw new Error('Access to secret or Git internal files is blocked');
  if (write && /^\.bex([\\/]|$)/i.test(relative)) throw new Error('The agent cannot change its own harness (.bex)');
  return full;
}

export function isDangerousCommand(command) {
  const c = String(command || '').trim().toLowerCase();
  return /\b(rm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+|rmdir\s+\/s|del\s+\/s|format\s+[a-z]:|diskpart|shutdown|restart-computer|stop-computer|reg\s+delete|remove-item\s+.*-recurse|invoke-expression|set-executionpolicy)\b/.test(c)
    || /powershell(?:\.exe)?\s+.*-(?:enc|encodedcommand)\b/.test(c)
    || /\b(curl|wget)\b.*\|\s*(sh|bash)\b/.test(c);
}

/** Child processes never inherit API keys or bot tokens. */
export function cleanEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)/i.test(k)));
}
