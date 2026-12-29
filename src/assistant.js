// Tools and context that let plain requests do everything, with no commands.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createTools } from './tools.js';
import { safePath } from './safety.js';

export const GUIDE = `The user speaks plain language and should never need a command. Choose tools yourself and finish the whole request.
For a question or small talk, reply at once with {"done":true,"summary":"your answer"}. The summary is what the user reads.
Use desktop only for work that needs the screen or another app. Say honestly if a tool failed or was denied.`;

export function assistantTools({ root, desktop }) {
  const index = path.join(root, '.bex', 'checkpoints', 'index.json');
  return {
    ...createTools({ root }),
    // kind "exec": asks first unless the user started BEX in trusted mode.
    desktop: { kind: 'exec', args: '{"request":"what to do on screen"}', run: async ({ request }) => desktop(String(request || '')) },
    undo_last_change: { kind: 'edit', args: '{}', run: async () => {
      const items = JSON.parse(await fs.readFile(index, 'utf8').catch(() => '[]'));
      const item = items.pop();
      if (!item) throw new Error('Nothing to undo');
      const target = safePath(root, item.target, { write: true });
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(item.backup, target);
      await fs.writeFile(index, JSON.stringify(items, null, 2) + '\n');
      return `Restored ${path.relative(root, target)}`;
    } },
  };
}

export function withContext(request, history, limit = 8) {
  const recent = history.slice(-limit).map(h => `${h.role === 'model' ? 'BEX' : 'User'}: ${String(h.content).slice(0, 1500)}`);
  return recent.length ? `Earlier conversation:\n${recent.join('\n')}\n\nCurrent request: ${request}` : request;
}
