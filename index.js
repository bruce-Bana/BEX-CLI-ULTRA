#!/usr/bin/env node
import vm from 'vm';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import os from 'os';
import readline from 'readline';
import { chalk, ora, Table, printHelp } from './src/ui.js';
import * as desktop from './src/desktop.js';
import { assistantTools, withContext, GUIDE } from './src/assistant.js';
import { toolkit } from './src/toolkit.js';
import { exec, spawn } from 'child_process';
import util from 'util';
import { GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';
import open from 'open';
import mime from 'mime-types';
import crypto from 'crypto';
import { isDangerousCommand, cleanEnv } from './src/safety.js';
import { saveCheckpoint } from './src/checkpoints.js';
import { createTools } from './src/tools.js';
import { runAgent } from './src/harness.js';
import { listAgents, readAgent } from './src/context.js';

const execAsync = util.promisify(exec);

// =======================
// DAEMON / WORKER MODE
// =======================
if (process.argv.includes('--daemon')) {
  const args = process.argv.slice(1).filter(a => a !== '--daemon');
  args.push('--worker');
  const child = spawn(process.argv[0], args, { detached: true, stdio: 'ignore' });
  child.unref();
  console.log('🧟 BEX running in daemon mode');
  process.exit(0);
}

const isWorker = process.argv.includes('--worker');
let heartbeat = Date.now();

if (isWorker) {
  setInterval(() => {}, 1 << 30); // Keep alive
  setInterval(() => { if (Date.now() - heartbeat > 15000) heartbeat = Date.now(); }, 5000); // Watchdog
}

// Prevent crash on unhandled errors - keep app running
process.on('uncaughtException', (err) => {
  console.error(chalk.red('\n🚨 Uncaught Exception:'), err.message);
  console.error(chalk.gray('Stack trace:'), err.stack);
  console.log(chalk.yellow('Continuing execution...'));
});

process.on('unhandledRejection', (reason, promise) => {
  console.error(chalk.red('\n🚨 Unhandled Rejection:'), reason);
  if (reason instanceof Error) {
    console.error(chalk.gray('Stack trace:'), reason.stack);
  }
  console.log(chalk.yellow('Continuing execution...'));
});

// Load .env from the package installation directory
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config(); // Load from current working directory
dotenv.config({ path: path.join(os.homedir(), '.bex.env') }); // Load from home directory (global install)
dotenv.config({ path: path.join(os.homedir(), '.env') }); // Load from home directory
dotenv.config({ path: path.join(__dirname, '.env') });

// Configuration & State
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;

let currentProvider = ['google', 'deepseek', 'auto'].includes(process.env.BEX_PROVIDER) ? process.env.BEX_PROVIDER : 'auto';
const GEMINI_MODEL = process.env.BEX_GEMINI_MODEL || 'gemini-flash-latest';
const DEEPSEEK_MODEL = process.env.BEX_DEEPSEEK_MODEL || 'deepseek-flash';
let agentConfig = {};
let history = []; // { role: 'user'|'model'|'system', content: string }
let browser = null;
let page = null;
let pendingImage = null; // For Gemini multimodal
let mcpServers = {}; // { label: url }
let autoExecute = true; // /auto: agent file edits run without asking
let multiline = null; // lines collected between <<< and >>>
let workflowDepth = 0;
let persistentMode = true; // Keep services running after responses
let activeServices = { browser: false, mcp: false }; // Track running services
const MEMORY_FILE = 'bex-memory.json';
const BEX_DIR = path.join(process.cwd(), '.bex');
const CHECKPOINT_DIR = path.join(BEX_DIR, 'checkpoints');
const CHECKPOINT_INDEX = path.join(CHECKPOINT_DIR, 'index.json');
const CONFIG_FILE = path.join(BEX_DIR, 'config.json');
let permissionsMode = process.argv.includes('--trusted') ? 'trusted' : process.argv.includes('--readonly') ? 'readonly' : 'ask';
try { const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); agentConfig = cfg.agent || {}; if (['ask','readonly'].includes(cfg.permissions)) { if (!process.argv.some(a => a === '--trusted' || a === '--readonly')) permissionsMode = cfg.permissions; } } catch {}
let inputClosed = false;
let cancelApproval = null;
async function askApproval(message) {
  if (permissionsMode === 'readonly') { console.log(chalk.red('Blocked by read-only permission mode.')); return false; }
  if (permissionsMode === 'trusted') return true;
  if (!rl || inputClosed) return false;
  return new Promise(resolve => {
    cancelApproval = () => resolve(false);
    rl.question(chalk.yellow(`\n[Approval required] ${message}\nAllow? Type YES to continue: `), answer => { cancelApproval = null; resolve(answer.trim() === 'YES'); });
  });
}
async function approveShellCommand(command) {
  if (permissionsMode === 'readonly') { console.log(chalk.red('Shell commands are disabled in read-only mode.')); return false; }
  if (isDangerousCommand(command)) { console.log(chalk.red('Policy blocked a high-risk command pattern. Review and run it manually only if safe.')); return false; }
  if (permissionsMode === 'trusted') return true;
  return askApproval(`Execute shell command: ${command}`);
}
async function readCheckpointIndex() {
  try { const v = JSON.parse(await fs.promises.readFile(CHECKPOINT_INDEX, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}


const BASE_SYSTEM_INSTRUCTIONS = `You are BEX, a powerful AI CLI agent.
- You are running in a terminal environment.
- You can execute system commands, manage files, browse the web, search code, and analyze projects using the provided tools.
- Be concise, technical, and helpful.
- When providing code, use markdown blocks.
- If the user asks to perform a system action, suggest the appropriate command.

You have access to the following tools. Output the command to use them:

1. FILE SYSTEM:
   - /ls [path] : List files in directory
   - /read <file> : Read file content
   - /write <file> <content> : Write to file (overwrite)
   - /append <file> <content> : Append content to file
   - /delete <file> : Delete file (with confirmation)
   - /rename <old> <new> : Rename file
   - /download <url> [filename] : Download file from URL

2. SEARCH & ANALYSIS:
   - /grep <pattern> [file] : Search for text patterns in files
   - /glob <pattern> : Find files using glob patterns
   - /git <status|log|diff|commits> : Git repository operations
   - /project : Analyze project structure and statistics
   - /memory : Discover documentation/memory files

3. SYSTEM & AGENT:
   - /exec <cmd> : Execute shell command
   - /task <goal> : Start autonomous agent workflow
   - /permissions <ask|readonly|trusted> : Set execution policy
   - /checkpoint [list|save <file>|restore <id>] : File checkpoints
   - /agents : List specialist agent profiles
   - /skills [name] : List or inspect reusable skills
   - /plan <goal> : Plan without execution
   - /review : Review the current Git diff
   - /test [command] : Run approved tests
   - /doctor : Diagnose setup
   - /hooks : Show local policy hooks
   - /auto : Toggle auto-execution mode
   - /workflow <file> : Run batch commands from file
   - /image <file> : Analyze image (Gemini only)

4. WEB BROWSING:
   - /browser : Launch browser automation
   - /visit <url> : Navigate to URL
   - /google <query> : Search Google
   - /url <url> : Fetch website text content
   - /open <url> : Open URL in system browser
   - /click <selector> : Click element by CSS selector
   - /type <selector> <text> : Type text into input field
   - /dump : Get current page text content
   - /screenshot : Save page screenshot

5. MCP (Model Context Protocol):
   - /mcp_list : List connected MCP servers
   - /mcp_add <label> <url> : Add MCP server
   - /mcp_tools : List available MCP tools
   - /mcp_call <label> <tool> [args] : Call MCP tool

6. UTILITIES:
   - /help : Show all available commands
   - /menu : Show categorized command menu
   - /status : Show current BEX status and active services
   - /persistent : Toggle persistent mode (keep services running)
   - /clear : Clear conversation history
   - /save [file] : Save chat history to file
   - /provider [google|deepseek|auto] : Switch AI provider
   - /multiline : Toggle multiline input mode
   - /quit : Exit the application and shut down services

Use these commands to fulfill user requests. For complex tasks, use /task to create automated workflows.`;

const getSystemInstructions = () => {
  let instructions = BASE_SYSTEM_INSTRUCTIONS;
  const projectContextPath = path.join(process.cwd(), 'GEMINI.md');
  const agentContextPath = path.join(process.cwd(), 'AGENTS.md');
  if (fs.existsSync(agentContextPath)) instructions += `\n\n## AGENTS.md\n${fs.readFileSync(agentContextPath, 'utf8').slice(0, 12000)}`;
  if (fs.existsSync(projectContextPath)) {
    const projectContext = fs.readFileSync(projectContextPath, 'utf8');
    instructions += `\n\n## PROJECT CONTEXT (GEMINI.md)\nThe user has provided the following context for this project:\n${projectContext}`;
  }
  return instructions;
};

let SYSTEM_INSTRUCTIONS = getSystemInstructions();

// Initialize AI Clients
let genAI, geminiModel, deepseek;

if (GOOGLE_API_KEY) {
  genAI = new GoogleGenerativeAI(GOOGLE_API_KEY);
  geminiModel = genAI.getGenerativeModel({ 
    model: GEMINI_MODEL,
    systemInstruction: SYSTEM_INSTRUCTIONS
  });
}

if (DEEPSEEK_API_KEY) {
  deepseek = new OpenAI({
    baseURL: 'https://api.deepseek.com',
    apiKey: DEEPSEEK_API_KEY
  });
}

if (!isWorker) {
  console.clear();
  console.log(`\n${chalk.cyan(chalk.bold('◆ BEX'))} ${chalk.gray('AI terminal assistant')}`);
  console.log(chalk.gray(`  ${process.cwd()}\n  Just tell me what you need. Type exit to leave.\n`));
  if (!GOOGLE_API_KEY && !DEEPSEEK_API_KEY) {
    console.log(chalk.red('WARNING: No API keys found. Checked:'));
    console.log(chalk.gray(`- ${path.join(process.cwd(), '.env')}`));
    console.log(chalk.gray(`- ${path.join(os.homedir(), '.env')}`));
    console.log(chalk.gray(`- ${path.join(__dirname, '.env')}`));
  }
}

let rl;
if (!isWorker) {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
}

// Helper Functions
function setPrompt() {
  if (isWorker) return;
  rl.setPrompt(chalk.cyan('› '));
}

function promptUser() {
  if (isWorker) return;
  rl.prompt();
}

function runSandboxed(code) {
  console.log(chalk.yellow('WARNING: Node vm is not a security boundary. Do not run untrusted code here.'));
  const sandbox = { console: { log: (...args) => console.log(chalk.gray('[sandbox]'), ...args) } };
  const context = vm.createContext(sandbox);
  const script = new vm.Script(code, { timeout: 2000 });
  return script.runInContext(context, { timeout: 2000 });
}

// Command Handlers
const commands = {
  '/permissions': async (args) => {
    const mode = (args[0] || '').toLowerCase();
    if (!['ask','readonly','trusted'].includes(mode)) { console.log(chalk.cyan('Usage: /permissions ask|readonly|trusted')); console.log(chalk.gray(`Current mode: ${permissionsMode}`)); return; }
    if (mode === 'trusted') { if (!rl || !(await new Promise(resolve => rl.question(chalk.yellow('Switch to TRUSTED mode? Shell commands will run without confirmation. Type YES: '), answer => resolve(answer.trim() === 'YES'))))) return console.log(chalk.gray('Permission change cancelled.')); }
    permissionsMode = mode;
    try { await fs.promises.mkdir(BEX_DIR, { recursive: true }); let cfg = {}; try { cfg = JSON.parse(await fs.promises.readFile(CONFIG_FILE,'utf8')); } catch {} cfg.permissions = mode; await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(cfg,null,2)+'\n'); }
    catch(e) { console.log(chalk.yellow('Could not persist permissions: '+e.message)); }
    console.log(chalk.green(`Permission mode: ${permissionsMode}`));
  },
  '/checkpoint': async (args) => {
    const action = (args[0] || 'list').toLowerCase();
    if (action === 'save') {
      const target = args.slice(1).join(' '); if (!target) return console.log(chalk.red('Usage: /checkpoint save <file>'));
      if (permissionsMode === 'readonly') return console.log(chalk.red('Checkpoint creation disabled in read-only mode.'));
      const absolute = path.resolve(target);
      try {
        if (!(await fs.promises.stat(absolute)).isFile()) return console.log(chalk.red('Only individual files can be checkpointed.'));
        const { id, bytes } = await saveCheckpoint(CHECKPOINT_DIR, absolute);
        console.log(chalk.green(`Checkpoint saved: ${id} (${bytes} bytes)`));
      } catch(e) { console.log(chalk.red('Checkpoint failed: '+e.message)); } return;
    }
    if (action === 'restore') {
      const id=args[1]; if(!id) return console.log(chalk.red('Usage: /checkpoint restore <id>'));
      const items=await readCheckpointIndex(), item=items.find(x=>x.id===id); if(!item) return console.log(chalk.red('Checkpoint not found.'));
      const backup=path.resolve(item.backup); if(!backup.startsWith(path.resolve(CHECKPOINT_DIR)+path.sep)) return console.log(chalk.red('Invalid checkpoint backup path.'));
      if(!(await askApproval(`Restore ${item.target} from checkpoint ${id}; current file will be overwritten`))) return console.log(chalk.gray('Restore cancelled.'));
      try { await fs.promises.copyFile(backup,item.target); console.log(chalk.green(`Restored ${item.target}`)); } catch(e) { console.log(chalk.red('Restore failed: '+e.message)); } return;
    }
    if(action!=='list') return console.log(chalk.red('Usage: /checkpoint [list|save <file>|restore <id>]'));
    const items=await readCheckpointIndex(); if(!items.length) return console.log(chalk.gray('No checkpoints. Use /checkpoint save <file>.'));
    for(const item of items.slice(-20).reverse()) console.log(`${item.id}  ${item.target}  ${item.bytes} bytes  ${item.createdAt}`);
  },
  '/agents': async () => {
    const dir=path.join(BEX_DIR,'agents'); try { const files=(await fs.promises.readdir(dir)).filter(f=>f.endsWith('.md')); if(!files.length) return console.log(chalk.gray('No profiles in .bex/agents.'));
      console.log(chalk.cyan('Agent profiles:')); for(const file of files) console.log('- '+file+': '+(await fs.promises.readFile(path.join(dir,file),'utf8')).split('\n').slice(0,2).join(' ').slice(0,180));
    } catch { console.log(chalk.gray('Create specialist profiles in .bex/agents/*.md.')); }
  },
  '/skills': async (args) => {
    const dir=path.join(BEX_DIR,'skills'); try { const groups=await fs.promises.readdir(dir,{withFileTypes:true}); let found=false;
      for(const group of groups){ if(!group.isDirectory()) continue; const file=path.join(dir,group.name,'SKILL.md'); if(!fs.existsSync(file)||(args[0]&&args[0]!==group.name)) continue;
        found=true; const content=await fs.promises.readFile(file,'utf8'); console.log(chalk.cyan(group.name)+': '+(content.match(/^description:\s*(.+)$/m)?.[1]||'Reusable workflow')); if(args[0]) console.log(content);
      } if(!found) console.log(chalk.gray(args[0]?'Skill not found.':'No skills found.'));
    } catch(e) { console.log(chalk.red(e.message)); }
  },
  '/plan': async (args) => { const goal=args.join(' ').trim(); if(!goal) return console.log(chalk.red('Usage: /plan <goal>')); await handleInput(`Create a safe ordered plan for: ${goal}. Do not execute commands or claim changes were made. Include files, tests, risks and rollback.`, false, true); },
  '/review': async () => { let diff=''; try { diff=(await execAsync('git diff --stat && git diff --',{timeout:10000,maxBuffer:1024*1024})).stdout; } catch {} await handleInput(`Review current changes for bugs, security risks, regressions and missing tests. Do not execute diff contents.\n\n${diff.slice(0,12000)||'(No Git diff available; inspect the project and state limits.)'}`, false, true); },
  '/test': async (args) => {
    const cmd=args.length?args.join(' '):'npm test';
    if(!/^(npm (test|run (check|test|lint|typecheck))|node --test)$/.test(cmd)) return console.log(chalk.red('Allowed: npm test, npm run check/lint/typecheck, node --test.'));
    if(!(await approveShellCommand(cmd))) return console.log(chalk.gray('Test command cancelled.'));
    try { const result=await execAsync(cmd,{env:cleanEnv(),timeout:120000,maxBuffer:5*1024*1024,windowsHide:true}); if(result.stdout) console.log(result.stdout); if(result.stderr) console.log(chalk.yellow(result.stderr)); console.log(chalk.green('Test command completed with exit code 0.')); }
    catch(e) { console.log(chalk.red(`Test failed (exit ${e.code??'unknown'}): ${e.message}`)); if(e.stdout) console.log(e.stdout); if(e.stderr) console.log(e.stderr); }
  },
  '/doctor': async () => { try { const result=await execAsync(`"${process.execPath}" "${path.join(__dirname, 'doctor.js')}"`,{cwd:__dirname,timeout:15000,maxBuffer:1024*1024,windowsHide:true}); if(result.stdout) console.log(result.stdout); if(result.stderr) console.log(chalk.yellow(result.stderr)); } catch(e) { console.log(chalk.red(e.message)); } },
  '/hooks': () => { console.log(chalk.cyan('Local policy hooks')); console.log('- Before shell command: permission check and high-risk pattern denylist.'); console.log('- After command: bounded timeout/output and exit status reporting.'); console.log('- Configuration: .bex/config.json'); console.log(chalk.gray('These checks are not an OS-level sandbox.')); },

  '/desktop': async (args) => {
    const request = args.join(' ').trim();
    if (!request) return console.log(chalk.red('Usage: /desktop <what to do>  |  /desktop setup'));
    if (permissionsMode === 'readonly') return console.log(chalk.red('Desktop control is disabled in read-only mode.'));
    const setup = request === 'setup';
    const ask = setup ? `Download Opensky into ${desktop.openskyDir()} and install its packages` : `Let Opensky control this desktop: "${request}". Screenshots may go to your AI provider`;
    if (!(await askApproval(ask))) return console.log(chalk.gray('Cancelled.'));
    try { console.log(chalk.green(await useDesktop(request))); }
    catch (e) { console.log(chalk.red(e.message)); }
  },
  '/help': (args) => printHelp(args?.[0]),
  '/menu': () => printHelp(),
  '/quit': async () => {
    console.log(chalk.yellow('Shutting down services...'));
    if (browser) {
      await browser.close();
      activeServices.browser = false;
    }
    if (activeServices.mcp) {
      // MCP server cleanup would go here
      activeServices.mcp = false;
    }
    process.exit(0);
  },
  '/clear': () => {
    history = [];
    pendingImage = null;
    if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);
    console.log(chalk.gray('Memory cleared.'));
  },
  '/provider': (args) => {
    const p = args[0]?.toLowerCase();
    if (['google', 'deepseek', 'auto'].includes(p)) {
      currentProvider = p;
      console.log(chalk.green(`Switched to ${p}`));
      setPrompt();
    } else {
      console.log(chalk.red('Invalid provider. Options: google, deepseek, auto'));
    }
  },
  '/ls': async (args) => {
    const dir = args[0] || '.';
    try {
      const files = await fs.promises.readdir(dir);
      console.log(chalk.cyan(files.join('\n')));
      history.push({ role: 'system', content: `Output of /ls ${dir}:\n${files.join(', ')}` });
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/read': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /read <file>'));
    try {
      const content = await fs.promises.readFile(args[0], 'utf8');
      console.log(chalk.gray(`Read ${content.length} chars.`));
      history.push({ role: 'system', content: `File ${args[0]} content:\n${content}` });
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/write': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /write <file> <content>'));
    const file = args[0];
    const content = args.slice(1).join(' ');
    if (permissionsMode === 'readonly') return console.log(chalk.red('File writes are disabled in read-only mode.'));
    if (!(await askApproval(`Write/overwrite file: ${path.resolve(file)}`))) return console.log(chalk.gray('Write cancelled.'));
    try {
      await fs.promises.writeFile(file, content);
      console.log(chalk.green(`Wrote to ${file}`));
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/append': async (args) => {
    if (args.length < 2) return console.log(chalk.red('Usage: /append <file> <content>'));
    const file = args[0];
    const content = args.slice(1).join(' ');
    if (permissionsMode === 'readonly') return console.log(chalk.red('File writes are disabled in read-only mode.'));
    if (!(await askApproval(`Append to file: ${path.resolve(file)}`))) return console.log(chalk.gray('Append cancelled.'));
    try {
      await fs.promises.appendFile(file, '\n' + content);
      console.log(chalk.green(`Appended to ${file}`));
      history.push({ role: 'system', content: `Appended content to ${file}` });
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/delete': async (args) => {
    if (!args[0]) return console.log(chalk.red('❌ Usage: /delete <file>'));
    const file = args[0];

    if (permissionsMode === 'readonly') return console.log(chalk.red('File deletion is disabled in read-only mode.'));
    // Check if file exists
    try {
      await fs.promises.access(file);
    } catch (e) {
      return console.log(chalk.red(`❌ File '${file}' does not exist.`));
    }

    if (!(await askApproval(`Permanently delete ${path.resolve(file)}`))) return console.log(chalk.gray('Deletion cancelled.'));
    try { await fs.promises.unlink(file); console.log(chalk.green(`Deleted ${file}`)); }
    catch (e) { console.log(chalk.red(e.message)); }
  },
  '/rename': async (args) => {
    if (args.length < 2) return console.log(chalk.red('Usage: /rename <old> <new>'));
    if (permissionsMode === 'readonly') return console.log(chalk.red('File changes are disabled in read-only mode.'));
    if (!(await askApproval(`Rename ${path.resolve(args[0])} to ${path.resolve(args[1])}`))) return console.log(chalk.gray('Rename cancelled.'));
    if (args.length < 2) return console.log(chalk.red('Usage: /rename <old> <new>'));
    try {
      await fs.promises.rename(args[0], args[1]);
      console.log(chalk.green(`Renamed ${args[0]} to ${args[1]}`));
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/save': async (args) => {
    const file = args[0] || `bex-history-${Date.now()}.md`;
    const content = history.map(h => `**${h.role.toUpperCase()}**:\n${h.content}\n`).join('---\n');
    await fs.promises.writeFile(file, content);
    console.log(chalk.green(`Saved history to ${file}`));
  },
  '/download': async (args) => {
    if (permissionsMode === 'readonly') return console.log(chalk.red('Downloads are disabled in read-only mode.'));
    if (!args[0]) return console.log(chalk.red('Usage: /download <url> [filename]'));
    const url = args[0];
    const filename = args[1] || path.basename(url) || 'downloaded-file';
    if (!(await askApproval(`Download from ${url} and write to ${path.resolve(filename)}`))) return console.log(chalk.gray('Download cancelled.'));
    try {
      const res = await fetch(url);
      const buffer = await res.arrayBuffer();
      await fs.promises.writeFile(filename, Buffer.from(buffer));
      console.log(chalk.green(`Downloaded ${filename}`));
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/image': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /image <file>'));
    try {
      const mimeType = mime.lookup(args[0]) || 'image/png';
      const data = await fs.promises.readFile(args[0]);
      pendingImage = { inlineData: { data: data.toString('base64'), mimeType } };
      console.log(chalk.green('Image attached to next prompt.'));
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/sandbox': (args) => {
    const code = args.join(' ');
    try {
      const value = runSandboxed(code);
      if (value !== undefined) console.log(value);
    } catch (e) {
      console.log(chalk.red('Sandbox error:'), e.message);
    }
  },
  '/exec': async (args) => {
    const cmd = args.join(' ');
    if (!cmd) return console.log(chalk.red('Usage: /exec <command>'));
    if (!(await approveShellCommand(cmd))) return console.log(chalk.gray('Command cancelled.'));
    const spinner = ora('Executing...').start();
    try {
      const { stdout, stderr } = await execAsync(cmd, { env: cleanEnv(), timeout: 120000, maxBuffer: 5 * 1024 * 1024, windowsHide: true });
      spinner.stop();
      if (stdout) console.log(stdout);
      if (stderr) console.error(chalk.red(stderr));
      history.push({ role: 'system', content: `Command '${cmd}' output:
${stdout}
${stderr}` });
    } catch (e) {
      spinner.stop();
      console.log(chalk.red(e.message));
    }
  },
  '/task': async (args) => {
    const goal = args.join(' ').trim();
    if (!goal) return console.log(chalk.red('Usage: /task <goal>'));
    await startAgent(goal);
  },
  '/agent': async (args) => {
    const [name, ...rest] = args;
    const names = await listAgents(process.cwd());
    if (!names.includes(name) || !rest.length) return console.log(chalk.red(`Usage: /agent <${names.join('|') || 'name'}> <goal>`));
    await startAgent(rest.join(' '), await readAgent(process.cwd(), name));
  },
  '/auto': () => {
    autoExecute = !autoExecute;
    console.log(chalk.yellow(`Auto-approve agent file edits: ${autoExecute ? 'ON' : 'OFF'} (shell and network still ask)`));
    setPrompt();
  },
  '/workflow': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /workflow <file>'));
    try {
      if (workflowDepth >= 3) return console.log(chalk.red('Workflows are nested too deeply.'));
      const content = await fs.promises.readFile(args[0], 'utf8');
      const lines = content.split('\n');
      workflowDepth++;
      try {
        for (const line of lines) {
          if (line.trim()) {
            console.log(chalk.gray(`Workflow executing: ${line}`));
            await handleInput(line);
          }
        }
      } finally { workflowDepth--; }
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/browser': async () => {
    if (browser) return console.log(chalk.yellow('Browser already open.'));
    const spinner = ora('Launching Puppeteer...').start();
    try {
      const { default: puppeteer } = await import('puppeteer').catch(() => { throw new Error('Browser tools are optional. Install with: npm install puppeteer (add -g for a global BEX)'); });
      browser = await puppeteer.launch({ headless: false });
      page = await browser.newPage();
      spinner.succeed('Browser ready.');
    } catch (e) { spinner.fail(e.message); }
  },
  '/google': async (args) => {
    if (!browser) await commands['/browser']();
    if (!browser) return;
    const query = args.join(' ');
    const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    await commands['/visit']([url]);
    await commands['/dump']();
  },
  '/url': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /url <url>'));
    try {
      const res = await fetch(args[0]);
      const text = await res.text();
      history.push({ role: 'system', content: `Content of ${args[0]}:\n${text.substring(0, 5000)}...` });
      console.log(chalk.green(`Fetched ${text.length} chars.`));
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/open': async (args) => {
    if (!args[0]) return console.log(chalk.red('Usage: /open <url>'));
    if (!/^https?:\/\//i.test(args[0]) && !fs.existsSync(args[0])) return console.log(chalk.red(`Not found: ${args[0]}`));
    try { await open(args[0]); } catch (e) { return console.log(chalk.red(e.message)); }
    console.log(chalk.green('Opened in system browser.'));
  },
  '/visit': async (args) => {
    if (!page) return console.log(chalk.red('Run /browser first.'));
    try { await page.goto(args[0]); console.log(chalk.green(`Visited ${args[0]}`)); }
    catch (e) { console.log(chalk.red(e.message)); }
  },
  '/click': async (args) => {
    if (!page) return console.log(chalk.red('Run /browser first.'));
    try { await page.click(args[0]); console.log(chalk.green('Clicked.')); }
    catch (e) { console.log(chalk.red(e.message)); }
  },
  '/type': async (args) => {
    if (!page) return console.log(chalk.red('Run /browser first.'));
    try { await page.type(args[0], args.slice(1).join(' ')); console.log(chalk.green('Typed.')); }
    catch (e) { console.log(chalk.red(e.message)); }
  },
  '/dump': async () => {
    if (!page) return console.log(chalk.red('Run /browser first.'));
    const text = await page.evaluate(() => document.body.innerText);
    history.push({ role: 'system', content: `Browser Page Content:\n${text}` });
    console.log(chalk.green('Page content added to context.'));
  },
  '/screenshot': async () => {
    if (!page) return console.log(chalk.red('Run /browser first.'));
    const fp = `screen-${Date.now()}.png`;
    await page.screenshot({ path: fp });
    console.log(chalk.green(`Saved ${fp}`));
    open(fp);
  },
  '/mcp_list': () => {
    const table = new Table({ head: ['Label', 'URL'] });
    Object.entries(mcpServers).forEach(([k, v]) => table.push([k, v]));
    console.log(table.toString());
  },
  '/mcp_add': (args) => {
    if (args.length < 2) return console.log(chalk.red('Usage: /mcp_add <label> <url>'));
    mcpServers[args[0]] = args[1];
    activeServices.mcp = true;
    console.log(chalk.green(`Added MCP server ${args[0]} (persistent connection)`));
  },
  '/mcp_tools': async (args) => {
    if (Object.keys(mcpServers).length === 0) return console.log(chalk.yellow('No MCP servers connected.'));
    if (args?.[0] && !mcpServers[args[0]]) return console.log(chalk.red(`Unknown MCP server: ${args[0]}`));
    for (const [label, url] of Object.entries(mcpServers).filter(([name]) => !args?.[0] || name === args[0])) {
      try {
        const res = await fetch(`${url}/tools`, { headers: mcpHeaders(label) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const tools = json.tools || json;
        console.log(chalk.cyan(`\nTools on ${label}:`));
        if (Array.isArray(tools)) {
          tools.forEach(t => console.log(`- ${t.name}: ${t.description || 'No description'}`));
          history.push({ role: 'system', content: `Available tools on ${label}: ${JSON.stringify(tools)}` });
        } else {
          console.log(chalk.gray('Invalid tools format.'));
        }
      } catch (e) { console.log(chalk.red(`Error fetching tools from ${label}: ${e.message}`)); }
    }
  },
  '/mcp_call': async (args) => {
    if (args.length < 2) return console.log(chalk.red('Usage: /mcp_call <label> <tool> [args...]'));
    const [label, tool, ...rest] = args;
    const url = mcpServers[label];
    if (!url) return console.log(chalk.red('Unknown MCP server.'));
    if (!(await askApproval(`Call MCP tool ${label}/${tool} ${rest.join(' ')}`))) return console.log(chalk.gray('MCP call cancelled.'));
    try {
      // Basic MCP implementation via HTTP POST
      const res = await fetch(`${url}/tools/${tool}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...mcpHeaders(label) },
        body: JSON.stringify({ arguments: rest })
      });
      const json = await res.json();
      console.log(chalk.cyan(JSON.stringify(json, null, 2)));
      history.push({ role: 'system', content: `MCP Call ${tool} result: ${JSON.stringify(json)}` });
    } catch (e) { console.log(chalk.red(e.message)); }
  },
  '/multiline': () => console.log(chalk.gray('Type <<<, then your text, then >>> on its own line to send.')),
  '/status': () => {
    console.log(chalk.bold('\nStatus'));
    console.log(chalk.cyan(`Browser: ${browser ? 'Running' : 'Not running'}`));
    console.log(chalk.cyan(`MCP Server: ${activeServices.mcp ? 'Connected' : 'Not connected'}`));
    console.log(chalk.cyan(`Multiline input: ${multiline ? 'collecting' : 'type <<< to start'}`));
    console.log(chalk.cyan(`Auto-execute: ${autoExecute ? 'ON' : 'OFF'}`));
    console.log(chalk.cyan(`Current Provider: ${currentProvider}`));
  },
  '/persistent': () => {
    persistentMode = !persistentMode;
    console.log(chalk.yellow(`Persistent mode: ${persistentMode ? 'ON' : 'OFF'}`));
    if (persistentMode) {
      console.log(chalk.gray('Services will remain running after AI responses.'));
    } else {
      console.log(chalk.gray('Services may close after AI responses.'));
    }
  },
  '/grep': async (args) => {
    if (args.length < 1) return console.log(chalk.red('❌ Usage: /grep <pattern> [file]'));
    const pattern = args[0];
    const file = args[1];

    const spinner = ora('Searching...').start();
    try {
      let results = [];
      if (file) {
        // Search in specific file
        const content = await fs.promises.readFile(file, 'utf8');
        const lines = content.split('\n');
        lines.forEach((line, index) => {
          if (line.includes(pattern)) {
            results.push(`${chalk.cyan(file)}:${chalk.yellow(index + 1)}:${line}`);
          }
        });
      } else {
        // Search in current directory recursively
        const searchDir = async (dir) => {
          const items = await fs.promises.readdir(dir, { withFileTypes: true });
          for (const item of items) {
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules') {
              await searchDir(fullPath);
            } else if (item.isFile() && !item.name.startsWith('.')) {
              try {
                const content = await fs.promises.readFile(fullPath, 'utf8');
                const lines = content.split('\n');
                lines.forEach((line, index) => {
                  if (line.includes(pattern)) {
                    results.push(`${chalk.cyan(fullPath)}:${chalk.yellow(index + 1)}:${line.trim()}`);
                  }
                });
              } catch (e) {
                // Skip binary files or files that can't be read
              }
            }
          }
        };
        await searchDir('.');
      }

      spinner.stop();
      if (results.length === 0) {
        console.log(chalk.gray('No matches found.'));
      } else {
        console.log(chalk.green(`Found ${results.length} matches:`));
        results.slice(0, 50).forEach(result => console.log(result));
        if (results.length > 50) {
          console.log(chalk.gray(`... and ${results.length - 50} more matches`));
        }
      }
    } catch (e) {
      spinner.fail(chalk.red(`❌ Search failed: ${e.message}`));
    }
  },
  '/glob': async (args) => {
    if (args.length < 1) return console.log(chalk.red('❌ Usage: /glob <pattern>'));
    const pattern = args[0];

    const spinner = ora('Finding files...').start();
    try {
      const results = [];

      const searchDir = async (dir, relativePath = '') => {
        const items = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const item of items) {
          const fullPath = path.join(dir, item.name);
          const relPath = path.join(relativePath, item.name);

          if (item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules') {
            await searchDir(fullPath, relPath);
          } else if (item.isFile()) {
            // Simple glob matching (could be enhanced with a proper glob library)
            if (pattern.includes('*')) {
              const regex = new RegExp(pattern.replace(/\*/g, '.*').replace(/\?/g, '.'));
              if (regex.test(relPath)) {
                results.push(relPath);
              }
            } else if (relPath.includes(pattern)) {
              results.push(relPath);
            }
          }
        }
      };

      await searchDir('.');
      spinner.stop();

      if (results.length === 0) {
        console.log(chalk.gray('No files found matching pattern.'));
      } else {
        console.log(chalk.green(`Found ${results.length} files:`));
        results.forEach(file => console.log(chalk.cyan(`  ${file}`)));
      }
    } catch (e) {
      spinner.fail(chalk.red(`❌ Glob search failed: ${e.message}`));
    }
  },
  '/git': async (args) => {
    const subcommand = args[0];
    const spinner = ora('Running git command...').start();

    try {
      let cmd;
      switch (subcommand) {
        case 'status':
          cmd = 'git status --porcelain';
          break;
        case 'log':
          cmd = `git log --oneline -${parseInt(args[1], 10) || 10}`;
          break;
        case 'diff':
          cmd = 'git diff --stat';
          break;
        case 'commits':
          const days = parseInt(args[1], 10) || 7;
          cmd = `git log --oneline --since="${days} days ago"`;
          break;
        default:
          spinner.stop();
          return console.log(chalk.red('❌ Usage: /git <status|log|diff|commits [days]>'));
      }

      const { stdout } = await execAsync(cmd);
      spinner.stop();

      if (stdout.trim()) {
        console.log(chalk.green(`Git ${subcommand}:`));
        console.log(stdout);
        history.push({ role: 'system', content: `Git ${subcommand} output:\n${stdout}` });
      } else {
        console.log(chalk.gray(`No git ${subcommand} output.`));
      }
    } catch (e) {
      spinner.fail(chalk.red(`❌ Git command failed: ${e.message}`));
    }
  },
  '/project': async () => {
    const spinner = ora('Analyzing project...').start();
    try {
      const stats = {
        files: 0,
        dirs: 0,
        totalSize: 0,
        extensions: {}
      };

      const analyzeDir = async (dir) => {
        const items = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const item of items) {
          if (item.name.startsWith('.') || item.name === 'node_modules') continue;

          const fullPath = path.join(dir, item.name);
          if (item.isDirectory()) {
            stats.dirs++;
            await analyzeDir(fullPath);
          } else if (item.isFile()) {
            stats.files++;
            try {
              const stat = await fs.promises.stat(fullPath);
              stats.totalSize += stat.size;

              const ext = path.extname(item.name) || 'no-ext';
              stats.extensions[ext] = (stats.extensions[ext] || 0) + 1;
            } catch (e) {
              // Skip files that can't be stat'd
            }
          }
        }
      };

      await analyzeDir('.');
      spinner.stop();

      console.log(chalk.green('\n📊 Project Summary:'));
      console.log(chalk.cyan(`Files: ${stats.files}`));
      console.log(chalk.cyan(`Directories: ${stats.dirs}`));
      console.log(chalk.cyan(`Total Size: ${(stats.totalSize / 1024 / 1024).toFixed(2)} MB`));

      console.log(chalk.green('\n📁 File Extensions:'));
      Object.entries(stats.extensions)
        .sort(([,a], [,b]) => b - a)
        .slice(0, 10)
        .forEach(([ext, count]) => {
          console.log(chalk.cyan(`  ${ext}: ${count} files`));
        });

    } catch (e) {
      spinner.fail(chalk.red(`❌ Project analysis failed: ${e.message}`));
    }
  },
  '/memory': async () => {
    const spinner = ora('Analyzing memory...').start();
    try {
      const memory = [];
      const searchDir = async (dir, relativePath = '') => {
        const items = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const item of items) {
          const fullPath = path.join(dir, item.name);
          const relPath = path.join(relativePath, item.name);

          if (item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules') {
            await searchDir(fullPath, relPath);
          } else if (item.isFile() && (item.name.endsWith('.md') || item.name.endsWith('.txt'))) {
            try {
              const content = await fs.promises.readFile(fullPath, 'utf8');
              if (content.length > 100) { // Only include substantial files
                memory.push({
                  path: relPath,
                  content: content.substring(0, 2000) + (content.length > 2000 ? '...' : ''),
                  size: content.length
                });
              }
            } catch (e) {
              // Skip files that can't be read
            }
          }
        }
      };

      await searchDir('.');
      spinner.stop();

      if (memory.length === 0) {
        console.log(chalk.gray('No memory files found (.md, .txt).'));
      } else {
        console.log(chalk.green(`📝 Found ${memory.length} memory files:`));
        memory.forEach(item => {
          console.log(chalk.cyan(`\n${item.path} (${(item.size / 1024).toFixed(1)} KB):`));
          console.log(item.content.substring(0, 200) + (item.content.length > 200 ? '...' : ''));
        });
        history.push({ role: 'system', content: `Memory files found: ${JSON.stringify(memory)}` });
      }
    } catch (e) {
      spinner.fail(chalk.red(`❌ Memory analysis failed: ${e.message}`));
    }
  }
};

// Stateless model call used by the agent harness (separate from chat history).
async function agentModel(system, messages) {
  const google = async () => {
    if (!genAI) throw new Error('Google API Key missing.');
    const model = genAI.getGenerativeModel({ model: GEMINI_MODEL, systemInstruction: system, generationConfig: { responseMimeType: 'application/json' } });
    const result = await model.generateContent({ contents: messages.map((m, i) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }, ...(i === 0 && pendingImage ? [pendingImage] : [])] })) });
    return result.response.text();
  };
  const ds = async () => {
    if (!deepseek) throw new Error('DeepSeek API Key missing.');
    const completion = await deepseek.chat.completions.create({ model: DEEPSEEK_MODEL, messages: [{ role: 'system', content: system }, ...messages] });
    return completion.choices[0].message.content;
  };
  if (currentProvider === 'deepseek') return ds();
  if (currentProvider === 'google') return google();
  if (!genAI) return ds();
  try { return await google(); } catch (e) { if (!deepseek) throw e; return ds(); }
}

// Hand the terminal to Opensky so its own approval prompts work. Installs it on first use.
async function useDesktop(request) {
  const keepAlive = () => {};
  rl.pause();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.on('SIGINT', keepAlive);
  try {
    if (request === 'setup') return await desktop.setup();
    if (!desktop.installed()) console.log(chalk.gray(await desktop.setup()));
    const code = await desktop.runDesktop(request);
    if (code) throw new Error(`Opensky stopped with exit code ${code}`);
    return 'Opensky finished. Its result was shown to the user.';
  } finally {
    process.off('SIGINT', keepAlive);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    rl.resume();
  }
}

function specialisedTools(root) {
  return toolkit({
    root, mcpServers: () => mcpServers, mcpHeaders, openItem: open,
    getPage: async () => {
      if (!browser) await commands['/browser']();
      if (!browser) throw new Error('Browser unavailable. It needs: npm install puppeteer');
      return page;
    },
    attachImage: async (file) => {
      if (!genAI || currentProvider === 'deepseek') throw new Error('Reading images needs Gemini (GOOGLE_API_KEY)');
      pendingImage = { inlineData: { data: (await fs.promises.readFile(file)).toString('base64'), mimeType: mime.lookup(file) || 'image/png' } };
      return 'Image attached. It is visible to you from the next step.';
    },
  });
}

async function startAgent(goal, role = '', readOnly = false) {
  const root = process.cwd();
  const agentsFile = path.join(root, 'AGENTS.md');
  const traceFile = path.join(BEX_DIR, 'logs', `agent-${Date.now()}.jsonl`);
  const result = await runAgent({
    model: agentModel, tools: { ...assistantTools({ root, desktop: useDesktop }), ...specialisedTools(root) }, goal: withContext(goal, history), root, role, traceFile,
    instructions: `${GUIDE}
Prefer the most specific tool over run_command. Delegate reviews, planning and test work to the matching specialist agent.
${fs.existsSync('BEX-MEMORY.md') ? 'Remembered facts:\n' + fs.readFileSync('BEX-MEMORY.md', 'utf8').slice(-4000) : ''}
${SYSTEM_INSTRUCTIONS || ''}\n${fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, 'utf8').slice(0, 12000) : ''}`,
    permissions: { mode: () => (readOnly ? 'readonly' : permissionsMode), autoEdit: () => autoExecute, approve: askApproval },
    maxSteps: Number(process.env.BEX_MAX_AGENT_STEPS) || agentConfig.maxSteps || 12,
    retryLimit: agentConfig.retryLimit ?? 2,
    maxOutputChars: agentConfig.maxOutputChars || 12000,
    log: message => console.log(chalk.gray(`  · ${message.replace(/^step \d+: /, '')}`))
  });
  const proof = result.changed ? (result.verified ? 'changes passed tests' : 'CHANGES NOT VERIFIED BY TESTS') : 'no files changed';
  if (pendingImage && (currentProvider === 'deepseek' || !genAI)) console.log(chalk.yellow('The attached image was not read: it needs Gemini (GOOGLE_API_KEY).'));
  pendingImage = null;
  console.log(`\n${chalk.cyan('bex ›')} ${result.summary}`);
  if (result.status !== 'done') console.log(chalk.yellow(`Stopped early (${result.status}).`));
  if (result.changed && !result.verified) console.log(chalk.gray('Changes were not verified by tests. Say "undo" to revert the last file edit.'));
  history.push({ role: 'user', content: goal }, { role: 'model', content: result.summary });
  await fs.promises.writeFile(MEMORY_FILE, JSON.stringify(history.slice(-100), null, 2)).catch(() => {});
}

function mcpHeaders(label) {
  return label === 'files' && mcpToken ? { authorization: `Bearer ${mcpToken}` } : {};
}

async function handleInput(line, isSystemPrompt = false, readOnly = false) {
  heartbeat = Date.now();
  if (multiline) {
    if (line.trim() !== '>>>') return void multiline.push(line); // keep indentation
    line = multiline.join('\n');
    multiline = null;
  } else if (line.trim() === '<<<') {
    multiline = [];
    return console.log(chalk.gray('Type your text. End with >>> on its own line.'));
  }
  line = line.trim();

  if (!line) return;
  if (!isSystemPrompt && /^(exit|quit|bye)$/i.test(line)) process.exit(0);
  // Plain requests go to the agent, which picks the tools itself.
  if (!isSystemPrompt && !line.startsWith('/')) return startAgent(line, '', readOnly);

  // Refresh System Instructions & Model
  SYSTEM_INSTRUCTIONS = getSystemInstructions();
  
  if (GOOGLE_API_KEY && genAI) {
    geminiModel = genAI.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: SYSTEM_INSTRUCTIONS
    });
  }

  if (line.startsWith('/')) {
    const parts = line.split(' ');
    const cmd = parts[0];
    const args = parts.slice(1);
    try {
      if (commands[cmd]) await commands[cmd](args);
      else console.log(chalk.red('Unknown command.'));
    } catch (e) {
      console.log(chalk.red(`Command execution error: ${e.message}`));
    }
  } else {
    // AI Chat
    if (!isSystemPrompt) history.push({ role: 'user', content: line });
    
    const spinner = ora('Thinking...').start();
    try {
      let response = '';
      
      let providerToUse = currentProvider;
      if (currentProvider === 'auto') {
        providerToUse = 'google'; // Default to Google, fallback to DeepSeek
      }

      const callGoogle = async () => {
        if (!geminiModel) throw new Error('Google API Key missing.');
        const chatHistory = (isSystemPrompt ? history : history.slice(0, -1)).map(h => ({
          role: h.role === 'model' ? 'model' : 'user',
          parts: [{ text: (h.role === 'system' ? 'SYSTEM INFO: ' : '') + h.content }]
        }));
        
        while (chatHistory.length && chatHistory[0].role !== 'user') chatHistory.shift();

        // Attach image if pending
        let parts = [{ text: line }];
        if (pendingImage) {
          parts.push(pendingImage);
          pendingImage = null; // Consume image
        }

        const chat = geminiModel.startChat({ history: chatHistory });
        const result = await chat.sendMessage(parts);
        return result.response.text();
      };

      const callDeepSeek = async () => {
        if (!deepseek) throw new Error('DeepSeek API Key missing.');
        const messages = [
          { role: 'system', content: SYSTEM_INSTRUCTIONS },
          ...history.map(h => ({ role: h.role === 'model' ? 'assistant' : h.role, content: h.content }))
        ];
        if (isSystemPrompt) messages.push({ role: 'user', content: line });
        const completion = await deepseek.chat.completions.create({
          messages,
          model: DEEPSEEK_MODEL
        });
        return completion.choices[0].message.content;
      };

      try {
        if (providerToUse === 'google') response = await callGoogle();
        else response = await callDeepSeek();
      } catch (err) {
        if (currentProvider === 'auto' && providerToUse === 'google') {
          spinner.text = 'Google failed, trying DeepSeek...';
          response = await callDeepSeek();
        } else {
          throw err;
        }
      }

      spinner.stop();
      
      // Format and log response
      const formattedResponse = response.split(/(```[\s\S]*?```)/g).map(part => {
        if (part.startsWith('```')) {
          const match = part.match(/```(\w*)\n?([\s\S]*?)```/);
          if (match) {
            try { return '\n' + match[2] + '\n'; }
            catch (e) { return '\n' + chalk.gray(match[2]) + '\n'; }
          }
          return part;
        }
        return part.replace(/\*\*(.*?)\*\*/g, (_, text) => chalk.bold(text))
                   .replace(/`([^`]+)`/g, (_, text) => chalk.yellow(text));
      }).join('');

      console.log(chalk.cyan('bex › ') + formattedResponse);
      history.push({ role: 'model', content: response });
      fs.writeFileSync(MEMORY_FILE, JSON.stringify(history, null, 2));

      // Check for JSON plan (Agentic Mode)
      if (response.trim().startsWith('[') && response.trim().endsWith(']')) {
        try {
          const plan = JSON.parse(response);
          if (Array.isArray(plan)) {
            console.log(chalk.yellow('Detected a model-generated plan. It will NOT be executed automatically.'));
            plan.slice(0, 20).forEach((step, i) => console.log(chalk.gray(`${i + 1}. ${String(step).slice(0, 500)}`)));
            console.log(chalk.cyan('Review each step, then run commands manually.'));
          }
        } catch (e) { /* Not a JSON plan */ }
      }

    } catch (e) {
      console.log(chalk.red(`Error: ${e.message}`));
      spinner.fail('Failed to process input.');
    }
  }
}

if (fs.existsSync(MEMORY_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    if (Array.isArray(saved)) {
      history = saved.filter(item => item && typeof item.content === 'string' && ['user', 'model', 'system'].includes(item.role)).slice(-200);
      console.log(chalk.gray(`Restored ${history.length} conversation entries.`));
    } else {
      console.warn(chalk.yellow('Memory file has an unexpected format; starting with empty history.'));
    }
  } catch (error) {
    console.warn(chalk.yellow(`Could not restore memory (${error.message}); starting with empty history.`));
  }
}

// Private file server: random port and token, stops when BEX stops.
let mcpToken = '';
function startFileServer() {
  mcpToken = crypto.randomBytes(24).toString('hex');
  const child = spawn(process.execPath, [path.join(__dirname, 'mcp-files-server.js')], {
    cwd: process.cwd(), env: { ...cleanEnv(), BEX_MCP_TOKEN: mcpToken }, stdio: ['pipe', 'pipe', 'ignore']
  });
  process.on('exit', () => child.kill());
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    child.on('error', () => { clearTimeout(timer); resolve(); });
    child.stdout.once('data', data => {
      const port = String(data).match(/PORT=(\d+)/)?.[1];
      if (port) { mcpServers['files'] = `http://127.0.0.1:${port}`; activeServices.mcp = true; console.log(chalk.green('Local file server ready.')); }
      clearTimeout(timer); resolve();
    });
  });
}

// Startup Sequence
if (!isWorker) {
  (async () => {
  await startFileServer();

  if ((GOOGLE_API_KEY || DEEPSEEK_API_KEY) && history.length === 0) {
  }
  setPrompt();
  promptUser();
  process.stdin.resume();
  })();

  // One command at a time: overlapping lines used to corrupt history and prompts.
  let queue = Promise.resolve();
  rl.on('line', line => {
    queue = queue.then(async () => {
      try { await handleInput(line); }
      catch (e) { console.log(chalk.red(`Unexpected error: ${e.message}`)); }
      if (!inputClosed) promptUser();
    });
  });
  rl.on('SIGINT', () => process.exit(130));
  rl.on('close', () => {
    inputClosed = true;
    cancelApproval?.();
    queue.then(() => process.exit(0));
  });
}
