import fs from 'node:fs/promises';
import path from 'node:path';

export async function saveCheckpoint(dir, target, max = 20) {
  const data = await fs.readFile(target);
  await fs.mkdir(dir, { recursive: true });
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${path.basename(target).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const backup = path.join(dir, `${id}.bak`);
  await fs.writeFile(backup, data, { flag: 'wx' });
  const index = path.join(dir, 'index.json');
  let items = [];
  try { items = JSON.parse(await fs.readFile(index, 'utf8')); } catch {}
  items.push({ id, target, backup, createdAt: new Date().toISOString(), bytes: data.length });
  for (const old of items.splice(0, Math.max(0, items.length - max))) await fs.rm(old.backup, { force: true });
  await fs.writeFile(index, JSON.stringify(items, null, 2) + '\n');
  return { id, bytes: data.length };
}
