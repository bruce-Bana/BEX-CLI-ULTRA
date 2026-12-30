// Desktop control through Opensky (github.com/saadkamal/opensky, MIT).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv as cleanEnv } from './tools.js';

export const OPENSKY_COMMIT = '7ffd88b';
export const openskyDir = (env = process.env) => env.OPENSKY_DIR || path.join(os.homedir(), '.bex', 'opensky');
const cli = (dir) => path.join(dir, 'bin', 'opensky-cli.js');
export const installed = (dir = openskyDir()) => fs.existsSync(cli(dir));

// Opensky gets its own provider settings, never BEX's other keys.
export function openskyEnv(env = process.env) {
  const own = Object.entries(env).filter(([k]) => /^(OPENSKY_|OPENROUTER_API_KEY$|AI_GATEWAY_API_KEY$)/.test(k));
  return { ...cleanEnv(env), ...Object.fromEntries(own) };
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
}

export async function setup(dir = openskyDir()) {
  if (installed(dir)) return 'Opensky is already installed.';
  const steps = [['git', ['clone', '--quiet', 'https://github.com/saadkamal/opensky', dir]],
    ['git', ['-C', dir, 'checkout', '--quiet', OPENSKY_COMMIT]],
    ['npm', ['ci', '--omit=dev', '--ignore-scripts', '--prefix', dir]]];
  for (const [command, args] of steps) {
    // npm is a .cmd script on Windows and needs the shell there.
    const shell = process.platform === 'win32' && command === 'npm';
    if (await run(command, shell ? args.map(a => `"${a}"`) : args, { env: cleanEnv(), shell, cwd: os.homedir() })) throw new Error(`Setup failed at: ${command} ${args[0]}`);
  }
  return `Opensky installed in ${dir}`;
}

export async function runDesktop(request, { env = process.env } = {}) {
  const dir = openskyDir(env);
  if (!installed(dir)) throw new Error('Opensky is not installed. Run /desktop setup');
  if (!request || request.startsWith('-')) throw new Error('Usage: /desktop <what to do>');
  const provider = env.BEX_OPENSKY_PROVIDER ? ['--provider', env.BEX_OPENSKY_PROVIDER] : [];
  return run(process.execPath, [cli(dir), ...provider, request], { env: openskyEnv(env) });
}
