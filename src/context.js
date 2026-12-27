import fs from 'node:fs/promises';
import path from 'node:path';

const NAME = /^[a-z0-9_-]+$/i;

export async function listSkills(root) {
  const dir = path.join(root, '.bex', 'skills');
  const out = [];
  for (const name of await fs.readdir(dir).catch(() => [])) {
    try {
      const text = await fs.readFile(path.join(dir, name, 'SKILL.md'), 'utf8');
      out.push({ name, description: text.match(/^description:\s*(.+?)\r?$/m)?.[1] || '' });
    } catch {}
  }
  return out;
}

export async function readSkill(root, name) {
  if (!NAME.test(name || '')) throw new Error('Invalid skill name');
  return fs.readFile(path.join(root, '.bex', 'skills', name, 'SKILL.md'), 'utf8');
}

export async function listAgents(root) {
  return (await fs.readdir(path.join(root, '.bex', 'agents')).catch(() => [])).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3));
}

export async function readAgent(root, name) {
  if (!NAME.test(name || '')) throw new Error('Invalid agent name');
  return fs.readFile(path.join(root, '.bex', 'agents', `${name}.md`), 'utf8');
}
