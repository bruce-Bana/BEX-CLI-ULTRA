import { styleText } from 'node:util';

const enabled = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (style) => (s) => (enabled ? styleText(style, String(s), { validateStream: false }) : String(s));

export const c = {
  dim: paint('gray'), red: paint('red'), green: paint('green'),
  yellow: paint('yellow'), cyan: paint('cyan'), magenta: paint('magenta'), bold: paint('bold')
};

// Model output and file content must not be able to drive the terminal
// (cursor moves could rewrite what an approval prompt appears to say).
export const clean = (s) => String(s).replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');

// For approval prompts: blank lines and padding must not push part of a command off screen.
export const visible = (s) => clean(s).replace(/\r?\n/g, '⏎ ').replace(/[ \t]{4,}/g, (gap) => ` ␣×${gap.length} `);

export const truncate = (s, max) => (s.length <= max ? s : `${s.slice(0, max * 0.7)}\n…[${s.length - max} characters omitted]…\n${s.slice(-max * 0.3)}`);
