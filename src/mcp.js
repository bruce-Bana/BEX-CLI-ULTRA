// MCP client. The official SDK probes for the stateless 2026-07-28 protocol and
// falls back to the older handshake, over stdio or Streamable HTTP.
import fs from 'node:fs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { userDir } from './config.js';
import { findExecutable } from './tools.js';

const expand = (value, workspace) => String(value).replace(/\$\{(\w+)\}/g, (_, name) => (name === 'workspace' ? workspace : process.env[name] ?? ''));
const expandAll = (object = {}, workspace) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, expand(v, workspace)]));

// Your own servers start outside the project, so a cloned repository cannot
// stand in for "npx" or for a package in its node_modules.
export function launch(s, cwd) {
  const own = !s.fromProject;
  if (own) fs.mkdirSync(userDir(), { recursive: true });
  return {
    command: own ? findExecutable(s.command, cwd) : s.command,
    args: (s.args ?? []).map((a) => expand(a, cwd)),
    env: { ...getDefaultEnvironment(), ...expandAll(s.env, cwd) },
    cwd: s.cwd ? expand(s.cwd, cwd) : own ? userDir() : cwd,
    stderr: 'ignore'
  };
}
const safe = (s) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

export class Mcp {
  clients = new Map();
  tools = [];
  errors = [];

  async connect(servers = {}, cwd) {
    await Promise.all(Object.entries(servers).map(async ([label, s]) => {
      try {
        const client = new Client({ name: 'bex', version: '2.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 10000 } } });
        const transport = s.url
          ? new StreamableHTTPClientTransport(new URL(expand(s.url, cwd)), { requestInit: { headers: expandAll(s.headers, cwd) } })
          : new StdioClientTransport(launch(s, cwd));
        await client.connect(transport, { timeout: 30000 });
        this.clients.set(label, client);
        const { tools } = await client.listTools();
        for (const t of tools) this.add(label, client, t);
      } catch (e) {
        this.errors.push(`${label}: ${e.message}`);
      }
    }));
    this.tools.sort((a, b) => a.name.localeCompare(b.name));
  }

  add(label, client, t) {
    let name = `mcp__${safe(label)}__${safe(t.name)}`.slice(0, 64);
    for (let i = 2; this.tools.some((x) => x.name === name); i++) name = `${name.slice(0, 61)}_${i}`;
    const { $schema, ...parameters } = t.inputSchema ?? { type: 'object', properties: {} };
    this.tools.push({
      name,
      description: (t.description || t.name).slice(0, 1000),
      parameters,
      request: () => ({ kind: 'mcp' }),
      run: async (args, ctx) => {
        const result = await client.callTool({ name: t.name, arguments: args }, { signal: ctx.signal, timeout: 120000 });
        const text = (result.content ?? []).map((part) => part.type === 'text' ? part.text : `[${part.type} content]`).join('\n')
          || JSON.stringify(result.structuredContent ?? {});
        if (result.isError) throw new Error(text);
        return text;
      }
    });
  }

  async close() {
    await Promise.allSettled([...this.clients.values()].map((c) => c.close()));
  }
}
