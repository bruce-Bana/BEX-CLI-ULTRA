// Terminal UI with no dependencies. Colour is off for pipes, NO_COLOR and dumb terminals.
const on = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const paint = (code, end = 39) => (text) => on ? `\x1b[${code}m${text}\x1b[${end}m` : String(text);

// The 16 standard colours follow the user's light or dark terminal theme.
export const chalk = {
  red: paint(31), green: paint(32), yellow: paint(33), blue: paint(34),
  magenta: paint(35), cyan: paint(36), gray: paint(90), bold: paint(1, 22),
};

export function ora(text) {
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  let timer, i = 0;
  const api = {
    start() {
      if (on) timer = setInterval(() => process.stdout.write(`\r\x1b[2K${chalk.cyan(frames[i++ % frames.length])} ${text}`), 80);
      return api;
    },
    stop() { if (timer) { clearInterval(timer); timer = null; process.stdout.write('\r\x1b[2K'); } return api; },
    succeed(message = text) { api.stop(); console.log(`${chalk.green('✓')} ${message}`); return api; },
    fail(message = text) { api.stop(); console.log(`${chalk.red('✗')} ${message}`); return api; },
  };
  return api;
}

export class Table {
  constructor({ head = [] } = {}) { this.rows = head.length ? [head.map(chalk.bold)] : []; }
  push(...rows) { this.rows.push(...rows); }
  toString() {
    const size = (s) => String(s).replace(/\x1b\[\d+m/g, '').length;
    const width = [];
    for (const row of this.rows) row.forEach((c, i) => { width[i] = Math.max(width[i] || 0, size(c)); });
    return this.rows.map(row => '  ' + row.map((c, i) => c + ' '.repeat(width[i] - size(c))).join('  ').trimEnd()).join('\n');
  }
}

const HELP = {
  Chat: [['/provider <name>', 'google, deepseek or auto'], ['/multiline', 'multi-line input'], ['/image <file>', 'attach image'], ['/clear', 'clear context'], ['/save [file]', 'save history']],
  Agent: [['/task <goal>', 'run the agent'], ['/agent <name> <goal>', 'run a specialist'], ['/plan <goal>', 'plan only'], ['/review', 'review the diff'], ['/auto', 'auto-approve file edits'], ['/permissions <mode>', 'ask, readonly, trusted'], ['/checkpoint <action>', 'save, list, restore'], ['/agents  /skills', 'list profiles and skills']],
  Files: [['/ls /read /write', 'browse and edit'], ['/append /rename /delete', 'change files'], ['/grep /glob', 'search'], ['/git <cmd>', 'status, log, diff'], ['/project  /memory', 'project overview']],
  Run: [['/exec <cmd>', 'shell command'], ['/test [cmd]', 'run tests'], ['/workflow <file>', 'batch commands'], ['/sandbox <js>', 'evaluate JavaScript'], ['/doctor  /hooks', 'diagnostics']],
  Web: [['/url /google /download', 'fetch from the web'], ['/browser /visit', 'open browser (needs puppeteer)'], ['/click /type /dump', 'control the page'], ['/screenshot  /open', 'capture or open'], ['/mcp_list /mcp_add', 'MCP servers'], ['/mcp_tools /mcp_call', 'MCP tools']],
  Desktop: [['/desktop setup', 'install Opensky'], ['/desktop <request>', 'control your screen']],
  Session: [['/status', 'current settings'], ['/help', 'this list'], ['/quit', 'exit']],
};

export function printHelp(topic = '') {
  const groups = Object.entries(HELP).filter(([name]) => !topic || name.toLowerCase() === topic.toLowerCase());
  for (const [name, rows] of groups.length ? groups : Object.entries(HELP)) {
    console.log('\n' + chalk.bold(name));
    for (const [command, text] of rows) console.log(`  ${chalk.cyan(command.padEnd(24))} ${chalk.gray(text)}`);
  }
  console.log(chalk.gray('\nType /help <group> to show one group, or just type to chat.\n'));
}
