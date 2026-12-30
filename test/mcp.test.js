import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Mcp } from '../src/mcp.js';

test('lists and calls tools on a real MCP server over stdio', async (t) => {
  const mcp = new Mcp();
  t.after(() => mcp.close());
  const fixture = path.join(import.meta.dirname, 'fixtures', 'mcp-server.js');
  await mcp.connect({
    demo: { command: process.execPath, args: [fixture] },
    broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] }
  }, import.meta.dirname);
  assert.equal(mcp.errors.length, 1);
  assert.match(mcp.errors[0], /^broken:/);
  const [tool] = mcp.tools;
  assert.equal(tool.name, 'mcp__demo__add');
  assert.equal(await tool.run({ a: 2, b: 3 }, {}), '5');
});
