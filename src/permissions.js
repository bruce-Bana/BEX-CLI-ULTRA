import fs from 'node:fs';
import path from 'node:path';

// auto (default): file edits in the workspace run and are checkpointed; commands,
// network and desktop actions ask first.
export const MODES = ['auto', 'ask', 'readonly', 'trusted'];

const SECRET = /(^|[\\/])(\.env(\.(?!example$)[^\\/]*)?|\.bex\.env|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.envrc|[^\\/]*\.env|\.git-credentials|\.kube[\\/]config|\.docker[\\/]config\.json|id_(rsa|ed25519|ecdsa)[^\\/]*|\.git[\\/]config|[^\\/]*\.(pem|key|pfx|p12))([\\/]|$)/i;
// Files that make something run later, or change what BEX is allowed to do.
const CONTROL = /(^|[\\/])(\.git|\.bex|\.github[\\/]workflows|\.husky|\.vscode|\.devcontainer|\.mcp\.json|node_modules|package\.json)([\\/]|$)/i;

const CATASTROPHIC = [
  /\brm\s+(-\S+\s+)*-\S*[rf]\S*\s+(-\S+\s+)*["']?(\/|~|\$HOME|%USERPROFILE%|[a-z]:[\\/])\*?["']?(\s|$|;|&)/i,
  /\b(mkfs(\.\w+)?|diskpart)\b/i,
  /\bformat\s+[a-z]:/i,
  /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+/i,
  /\b(rmdir|rd|del)\s+\/s\b/i,
  /\bremove-item\b.*-recurse/i,
  /\b(reg\s+delete|invoke-expression|set-executionpolicy)\b/i,
  /\bdd\b.*\bof=\/dev\/(sd|nvme|hd|disk)/i,
  /\b(shutdown|reboot|restart-computer|stop-computer)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:/,
  /\b(curl|wget|iwr|invoke-webrequest)\b.*\|\s*(sudo\s+)?(sh|bash|zsh|iex|invoke-expression)\b/i,
  /powershell(\.exe)?\s.*-(enc|encodedcommand)\b/i
];

// Windows quirks that would slip past these checks: merely looking up a UNC path
// contacts the remote host with your login hash, and "name::$DATA" or "name."
// open a file under a different-looking name.
export function windowsHazard(cwd, full) {
  const { root } = path.win32.parse(full);
  if (/^[\\/]{2}/.test(full) && root.toLowerCase() !== path.win32.parse(cwd).root.toLowerCase()) return 'network (UNC) paths are not allowed';
  if (full.slice(root.length).split(/[\\/]/).some((s) => s.includes(':') || /[. ]$/.test(s))) return 'file names with ":" or a trailing dot or space are not allowed';
  return null;
}

// Resolves symlinks on the part of the path that exists, so a link inside the
// workspace cannot point a write outside it.
export function resolveReal(cwd, target) {
  let current = path.resolve(cwd, target);
  const hazard = process.platform === 'win32' && windowsHazard(path.resolve(cwd), current);
  if (hazard) throw new Error(`Refused: ${hazard}.`);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...rest); }
    catch {
      let link = null;
      try { link = fs.readlinkSync(current); } catch {}
      if (link !== null) return resolveReal(path.dirname(current), path.join(path.resolve(path.dirname(current), link), ...rest));
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function inside(cwd, file) {
  const rel = path.relative(fs.realpathSync.native(cwd), file);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export const isSecret = (file) => SECRET.test(file);

// An allow rule is a command prefix. Anything that could chain a second command disqualifies it.
export function allowed(command, rules = []) {
  if (/[;&|`$<>\n\r(){}^%]/.test(command)) return false;
  return rules.some((r) => command === r || command.startsWith(`${r} `));
}

/**
 * @returns {{verdict: 'allow'|'ask'|'deny', reason?: string}}
 */
export function decide({ mode, kind, command, file, cwd, rules, toolName, approved }) {
  const deny = (reason) => ({ verdict: 'deny', reason });
  const ask = { verdict: 'ask' }, allow = { verdict: 'allow' };

  if (kind === 'read') {
    const outside = !inside(cwd, file), secret = isSecret(file);
    if (!outside && !secret) return allow;
    return mode === 'readonly' ? deny(secret ? 'secret files are not readable in read-only mode' : 'outside the workspace') : ask;
  }
  if (mode === 'readonly') return deny('read-only mode');
  if (kind === 'shell') {
    if (CATASTROPHIC.some((re) => re.test(command))) return deny('matches a destructive command pattern');
    return mode === 'trusted' || allowed(command, rules) ? allow : ask;
  }
  if (kind === 'write') {
    if (!inside(cwd, file)) return ask;
    if (CONTROL.test(path.relative(fs.realpathSync.native(cwd), file)) || isSecret(file)) return ask;
    return mode === 'trusted' || mode === 'auto' ? allow : ask;
  }
  // network, desktop and MCP tools
  return mode === 'trusted' || (rules ?? []).includes(toolName) || approved?.has(toolName) ? allow : ask;
}
