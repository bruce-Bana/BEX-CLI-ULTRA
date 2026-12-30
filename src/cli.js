import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { loadConfig, loadEnv, projectSensitive, trust } from './config.js';
import { Agent } from './agent.js';
import { Store } from './store.js';
import { Mcp } from './mcp.js';
import { agents, customCommands, skills } from './context.js';
import { MODES, resolveReal } from './permissions.js';
import { PROVIDERS, configured } from './providers.js';
import { runProcess } from './tools.js';
import { closeBrowser, imagePart } from './toolkit.js';
import * as desktop from './desktop.js';
import { c, clean, truncate } from './ui.js';

const VERSION = '2.0.0';

const USAGE = `BEX CLI ULTRA ${VERSION}

  bex                       interactive session
  bex -p "task"             run one task and exit (also reads piped input)
  bex -c                    continue the last session in this folder

Options:
  --provider <name>         ${Object.keys(PROVIDERS).join(', ')}, auto
  --model <id>              model id (needs --provider)
  --mode <mode>             ${MODES.join(', ')} (default auto)
  --trusted   --readonly    shortcuts for --mode
  --json                    with -p: print a JSON result
  -v, --version   -h, --help`;

const HELP = `
  /provider <name>   switch provider          /model <id>       switch model
  /mode <m>          auto|ask|readonly|trusted /plan [goal]     read-only planning
  /review            review the git diff      /init             write an AGENTS.md
  /skills  /agents   list extensions          /tools            list tools and MCP
  /image <file>      attach to next message   /compact          summarise history
  /resume [id]       reopen a session         /sessions         list sessions
  /undo              revert last file edit    /trust            enable project config
  /status  /doctor   inspect setup            /clear  /quit
  /agent <name> <goal> run a specialist       /test              run npm test
  /save [file]       export the chat          /desktop [setup|<request>]
  <<< ... >>>        multi-line input
  !<command>         run a shell command      \\ at line end     continue on next line
  Ctrl+C             cancel the current turn  .bex/commands/*.md become /commands`;

export async function main(argv = process.argv.slice(2)) {
  const { values: opt, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' }, continue: { type: 'boolean', short: 'c' }, json: { type: 'boolean' },
      provider: { type: 'string' }, model: { type: 'string' }, mode: { type: 'string' },
      trusted: { type: 'boolean' }, readonly: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }
    }
  });
  if (opt.help) return console.log(USAGE);
  if (opt.version) return console.log(VERSION);

  const cwd = process.cwd();
  // Stop Windows from running a git.exe or npm.cmd planted in the project folder.
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
  loadEnv(cwd);
  const config = loadConfig(cwd);
  if (opt.provider) config.provider = opt.provider;
  if (opt.model) config.model = opt.model;
  if (opt.mode) config.permissions = opt.mode;
  if (opt.trusted) config.permissions = 'trusted';
  if (opt.readonly) config.permissions = 'readonly';
  if (!MODES.includes(config.permissions)) throw new Error(`Mode must be one of: ${MODES.join(', ')}`);

  const headless = opt.print || !process.stdin.isTTY;
  // A mode picked by flag or command survives a config reload.
  let chosenMode = opt.mode || opt.trusted || opt.readonly ? config.permissions : undefined;
  const store = new Store(cwd);
  const mcp = new Mcp();
  let rl;

  const ask = async ({ tool, detail, preview, signal }) => {
    if (headless) { console.error(c.yellow(`Denied (no one to approve): ${tool} ${clean(detail).slice(0, 200)}. Use --mode trusted or an allow rule.`)); return false; }
    if (preview) console.log(c.dim(truncate(clean(preview), 3000)));
    if (preview?.length > 3000) console.log(c.yellow('Warning: the preview above is cut short.'));
    if (detail.length > 1000) console.log(c.yellow(`Warning: long request (${detail.length} characters). Read all of it.`));
    const answer = await new Promise((resolve) => {
      signal?.addEventListener('abort', () => resolve('n'), { once: true });
      rl.question(c.yellow(`Allow ${tool}: ${clean(detail)}\n[y]es / [N]o ${/^(mcp__|web_|browser_)/.test(tool) ? '/ [a]lways this session ' : ''}› `), { signal }, resolve);
    });
    if (answer.trim().toLowerCase() === 'a' && /^(mcp__|web_|browser_)/.test(tool)) agent.approved.add(tool);
    return /^(y|yes|a)$/i.test(answer.trim());
  };

  // Parallel read-only calls can each need approval; readline holds one question at a time.
  let pending = Promise.resolve();
  const approve = (request) => (pending = pending.then(() => ask(request), () => ask(request)));

  const agent = new Agent({
    cwd, config, store, mcp, approve,
    out: headless ? () => {} : (text) => process.stdout.write(clean(text)),
    log: (text) => (headless ? console.error(text) : console.log(text))
  });
  if (opt.continue) agent.messages = store.load() ?? [];

  const connect = async () => {
    await mcp.connect(config.mcpServers, cwd);
    for (const e of mcp.errors) console.error(c.yellow(`MCP ${clean(e)}`));
  };

  if (config.untrusted.length) console.error(c.yellow(`This project defines ${config.untrusted.join(', ')}. Ignored until you review it and run /trust.`));

  if (headless) {
    let prompt = positionals.join(' ');
    if (!process.stdin.isTTY) {
      let piped = '';
      for await (const chunk of process.stdin) piped += chunk;
      prompt = [prompt, piped.trim()].filter(Boolean).join('\n\n');
    }
    if (!prompt) throw new Error('No task given.');
    await connect();
    try {
      const result = await agent.send(prompt);
      console.log(opt.json ? JSON.stringify({ result, usage: agent.usage, session: store.session }) : clean(result));
    } finally { await Promise.all([mcp.close(), closeBrowser()]); }
    return;
  }

  console.log(c.bold(c.cyan(`\n  BEX CLI ULTRA ${VERSION}`)));
  console.log(c.dim(`  ${clean(cwd)}\n  providers: ${configured().join(', ') || 'none configured'} · mode: ${agent.mode} · /help\n`));
  await connect();

  let busy = null, images = [], buffer = '', block = null;
  // Ctrl+C cancels long work instead of quitting and leaving it running.
  const cancellable = async (work) => {
    busy = new AbortController();
    try { return await work(busy.signal); }
    finally { busy = null; }
  };
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, completer: (line) => {
    const all = ['/help', '/task', '/agent', '/test', '/save', '/desktop', '/auto', '/permissions', '/mcp', '/provider', '/model', '/mode', '/plan', '/review', '/init', '/skills', '/agents', '/tools', '/image', '/compact', '/resume', '/sessions', '/undo', '/trust', '/status', '/doctor', '/clear', '/quit', ...customCommands(cwd).map((x) => `/${clean(x.name)}`)];
    return [line.startsWith('/') ? all.filter((x) => x.startsWith(line)) : [], line];
  } });
  const prompt = () => { rl.setPrompt(c.cyan(`${agent.providerName}${agent.mode === 'auto' ? '' : `:${agent.mode}`} › `)); rl.prompt(); };

  const turn = async (text) => {
    busy = new AbortController();
    try {
      const attached = images; images = [];
      const result = await agent.send(text, { images: attached.length ? attached : undefined, signal: busy.signal });
      if (result.startsWith('Stopped after')) console.log(c.yellow(result));
      console.log('');
    } catch (e) {
      console.log(c.red(busy.signal.aborted ? '\nCancelled.' : `\n${clean(e.message)}`));
    } finally { busy = null; }
  };

  const commands = {
    help: () => console.log(HELP),
    quit: async () => { await Promise.all([mcp.close(), closeBrowser()]); process.exit(0); },
    clear: () => { agent.messages = []; store.session = new Store(cwd).session; console.log(c.dim('New session.')); },
    provider: (name) => {
      if (name !== 'auto' && !PROVIDERS[name]) return console.log(`Choose: ${Object.keys(PROVIDERS).join(', ')}, auto`);
      agent.providerName = name; agent.model = undefined;
    },
    model: (id) => {
      if (agent.providerName === 'auto') return console.log('Pick a provider first with /provider.');
      agent.model = id || undefined;
    },
    mode: async (mode) => {
      if (!MODES.includes(mode)) return console.log(`Current: ${agent.mode}. Choose: ${MODES.join(', ')}`);
      if (mode === 'trusted') {
        const answer = await new Promise((r) => rl.question(c.yellow('Trusted mode runs commands and edits without asking. Type YES: '), r));
        if (answer.trim() !== 'YES') return console.log('Unchanged.');
      }
      agent.mode = chosenMode = mode;
    },
    plan: async (goal) => { agent.mode = chosenMode = 'readonly'; console.log(c.dim('Read-only planning. Use /mode auto to build.')); if (goal) await turn(goal); },
    review: () => turn('Review the uncommitted changes (run git diff) for bugs, security risks, regressions and missing tests.'),
    init: () => turn('Inspect this project and write a concise AGENTS.md: purpose, layout, commands to build and test, and conventions. Keep existing content that is still correct.'),
    skills: () => console.log(skills(cwd).map((s) => `${c.cyan(clean(s.name))}  ${clean(s.description)}`).join('\n') || 'No skills. Add .agents/skills/<name>/SKILL.md'),
    agents: () => console.log(agents(cwd).map((a) => `${c.cyan(clean(a.name))}  ${clean(a.description)}`).join('\n') || 'No profiles in .bex/agents.'),
    tools: () => console.log(mcp.tools.length ? mcp.tools.map((t) => clean(t.name)).join('\n') : 'Built-in tools only. Add MCP servers to ~/.bex/config.json'),
    image: (file) => {
      if (!file) return console.log('Usage: /image <file>');
      images.push(imagePart(resolveReal(cwd, file)));
      console.log(c.dim('Attached to your next message.'));
    },
    compact: () => cancellable(async (signal) => console.log((await agent.compact(signal)) ? 'Compacted.' : 'Nothing to compact.')),
    sessions: () => console.log(store.sessions().slice(0, 15).join('\n') || 'No saved sessions.'),
    resume: (id) => {
      const messages = store.load(id || undefined);
      if (!messages) return console.log('Session not found.');
      agent.messages = messages;
      console.log(c.dim(`Resumed ${store.session} (${messages.length} messages).`));
    },
    undo: () => {
      if (agent.mode === 'readonly') return console.log('Not available in read-only mode.');
      const entry = store.undo();
      console.log(entry ? entry.map((e) => `${e.existed ? 'Restored' : 'Removed'} ${clean(e.file)}`).join('\n') : 'Nothing to undo.');
    },
    trust: async () => {
      console.log(clean(JSON.stringify(projectSensitive(cwd), null, 2)));
      const answer = await new Promise((r) => rl.question(c.yellow('These can run programs on your machine. Type YES to trust this project: '), r));
      if (answer.trim() !== 'YES') return console.log('Not trusted.');
      trust(cwd);
      Object.assign(config, loadConfig(cwd), { provider: agent.providerName });
      agent.mode = chosenMode ?? config.permissions;
      await mcp.close();
      Object.assign(mcp, new Mcp());
      await connect();
      console.log(c.green('Project configuration enabled.'));
    },
    status: () => console.log(`provider: ${agent.providerName}${agent.model ? ` (${agent.model})` : ''}\nmode: ${agent.mode}\nmessages: ${agent.messages.length}\ntokens: ${agent.usage.input} in, ${agent.usage.output} out\nMCP servers: ${mcp.clients.size}\nsession: ${store.session}`),
    task: (goal) => (goal ? turn(goal) : console.log('Usage: /task <goal> (or just type it)')),
    agent: (rest) => {
      const [name, ...goal] = rest.split(' ');
      if (!name || !goal.length) return console.log('Usage: /agent <name> <goal>');
      return turn(`Delegate this to the "${name}" agent with spawn_agent, then report its findings: ${goal.join(' ')}`);
    },
    test: () => cancellable(async (signal) => console.log(clean((await runProcess('npm test', { cwd, signal, timeoutMs: 600000 })).output))),
    save: (file) => {
      const target = resolveReal(cwd, file || `bex-history-${Date.now()}.md`);
      fs.writeFileSync(target, agent.messages.filter((m) => m.role !== 'tool' && m.content).map((m) => `**${m.role.toUpperCase()}**:\n${m.content}\n`).join('---\n'), { flag: 'wx' });
      console.log(c.green(`Saved ${target}`));
    },
    desktop: async (request) => {
      if (!request) return console.log('Usage: /desktop setup, then /desktop <what to do>');
      const ask = request === 'setup' ? `Download Opensky into ${desktop.openskyDir()} and install its packages` : `Let Opensky control this desktop: "${request}". Screenshots may go to your AI provider`;
      if (agent.mode === 'readonly') return console.log('Not available in read-only mode.');
      const answer = await new Promise((r) => rl.question(c.yellow(`${clean(ask)}\nType YES: `), r));
      if (answer.trim() !== 'YES') return console.log('Cancelled.');
      if (request === 'setup') return console.log(await desktop.setup());
      await desktop.runDesktop(request);
    },
    auto: () => { agent.mode = chosenMode = agent.mode === 'auto' ? 'ask' : 'auto'; console.log(c.dim(`Mode: ${agent.mode}`)); },
    permissions: (mode) => commands.mode(mode),
    mcp: () => commands.tools(),
    doctor: async () => {
      const r = await runProcess(`node "${path.join(import.meta.dirname, '..', 'doctor.js')}"`, { cwd });
      console.log(clean(r.output));
    }
  };

  const handle = async (line) => {
    if (!line) return;
    if (line.startsWith('!')) {
      const r = await cancellable((signal) => runProcess(line.slice(1), { cwd, signal }));
      console.log(clean(r.output));
      agent.messages.push({ role: 'user', content: `I ran \`${line.slice(1)}\`:\n${truncate(r.output, 8000)}` }, { role: 'assistant', content: 'Noted.', toolCalls: [] });
      return;
    }
    if (!line.startsWith('/')) return turn(line);
    const [, name, rest = ''] = line.match(/^\/(\S*)\s*(.*)$/s);
    if (Object.hasOwn(commands, name)) return commands[name](rest.trim());
    const custom = customCommands(cwd).find((x) => x.name === name);
    if (custom) return turn(custom.body.replaceAll('$ARGUMENTS', () => rest));
    console.log('Unknown command. /help lists them.');
  };

  // One line at a time; lines typed while busy are ignored rather than queued,
  // so they can never answer a later approval prompt.
  let handling = false;
  rl.on('line', async (line) => {
    if (handling) return;
    let full;
    if (block !== null) {
      if (line.trim() !== '>>>') { block.push(line); return; }
      full = block.join('\n').trim();
      block = null;
    } else if (line.trim() === '<<<') { block = []; return; }
    else if (line.endsWith('\\')) { buffer += `${line.slice(0, -1)}\n`; return; }
    else {
      full = (buffer + line).trim();
      buffer = '';
    }
    handling = true;
    try { await handle(full); }
    catch (e) { console.log(c.red(clean(e.message))); }
    finally { handling = false; prompt(); }
  });
  rl.on('SIGINT', () => {
    if (busy) busy.abort(new Error('Cancelled'));
    else commands.quit();
  });
  rl.on('close', () => Promise.all([mcp.close(), closeBrowser()]).finally(() => process.exit(0)));
  prompt();
}
