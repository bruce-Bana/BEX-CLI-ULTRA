#!/usr/bin/env node
// Local file tool server. Loopback only, bearer token required.
import express from 'express';
import fs from 'node:fs/promises';
import { safePath } from './src/safety.js';

const token = process.env.BEX_MCP_TOKEN;
if (!token) { console.error('BEX_MCP_TOKEN is required'); process.exit(1); }
const root = process.cwd();
const app = express();
app.use((req, res, next) => req.get('authorization') === `Bearer ${token}` ? next() : res.status(401).json({ error: 'Unauthorized' }));
app.use(express.json({ limit: '2mb' }));

app.get('/tools', (req, res) => res.json({ tools: [
  { name: 'readFile', description: 'Read a workspace file. args: filename' },
  { name: 'writeFile', description: 'Write a workspace file. args: filename, content' },
  { name: 'appendFile', description: 'Append to a workspace file. args: filename, content' },
] }));

app.post('/tools/:toolName', async (req, res) => {
  const { toolName } = req.params;
  if (!['readFile', 'writeFile', 'appendFile'].includes(toolName)) return res.status(404).json({ error: 'Tool not found' });
  try {
    const [name, ...rest] = req.body?.arguments || [];
    const file = safePath(root, name, { write: toolName !== 'readFile' });
    if (toolName === 'readFile') return res.json({ output: await fs.readFile(file, 'utf8') });
    if (toolName === 'writeFile') await fs.writeFile(file, rest.join(' '));
    else await fs.appendFile(file, '\n' + rest.join(' '));
    res.json({ output: `${toolName} ok: ${name}` });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

const server = app.listen(0, '127.0.0.1', () => console.log(`PORT=${server.address().port}`));
process.stdin.on('end', () => process.exit(0)); // exit with the parent
process.stdin.resume();
