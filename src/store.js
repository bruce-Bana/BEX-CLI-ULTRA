import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { userDir } from './config.js';

// Sessions and checkpoints live under the user's home, so they never end up in a commit.
const projectDir = (cwd) => path.join(userDir(), 'projects', crypto.createHash('sha1').update(fs.realpathSync(cwd)).digest('hex').slice(0, 16));
const mkdir = (dir) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; };
const newId = () => `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;

export class Store {
  constructor(cwd) {
    this.dir = projectDir(cwd);
    this.session = newId();
  }

  save(messages) {
    const dir = mkdir(path.join(this.dir, 'sessions'));
    const light = messages.map(({ images, ...m }) => m);
    fs.writeFileSync(path.join(dir, `${this.session}.json`), JSON.stringify(light), { mode: 0o600 });
  }

  sessions() {
    try { return fs.readdirSync(path.join(this.dir, 'sessions')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort().reverse(); }
    catch { return []; }
  }

  load(id) {
    const match = id ? this.sessions().find((s) => s.startsWith(id)) : this.sessions()[0];
    if (!match) return null;
    this.session = match;
    return JSON.parse(fs.readFileSync(path.join(this.dir, 'sessions', `${match}.json`), 'utf8'));
  }

  // Files changed by one action share a group, so one undo reverts them together.
  checkpoint(...files) {
    const dir = mkdir(path.join(this.dir, 'checkpoints'));
    const group = newId();
    const log = this.checkpoints();
    files.forEach((file, i) => {
      const existed = fs.existsSync(file);
      const entry = { id: `${group}-${i}`, group, file, existed };
      if (existed) fs.copyFileSync(file, path.join(dir, `${entry.id}.bak`));
      log.push(entry);
    });
    for (const old of log.splice(0, Math.max(0, log.length - 100))) fs.rmSync(path.join(dir, `${old.id}.bak`), { force: true });
    fs.writeFileSync(path.join(dir, 'log.json'), JSON.stringify(log));
  }

  checkpoints() {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'checkpoints', 'log.json'), 'utf8')); } catch { return []; }
  }

  undo() {
    const log = this.checkpoints();
    if (!log.length) return null;
    const dir = path.join(this.dir, 'checkpoints');
    const { group } = log.at(-1);
    const reverted = [];
    while (log.length && log.at(-1).group === group) {
      const entry = log.pop();
      if (entry.existed) {
        fs.mkdirSync(path.dirname(entry.file), { recursive: true });
        fs.copyFileSync(path.join(dir, `${entry.id}.bak`), entry.file);
      } else fs.rmSync(entry.file, { force: true });
      reverted.push(entry);
    }
    fs.writeFileSync(path.join(dir, 'log.json'), JSON.stringify(log));
    return reverted;
  }
}
