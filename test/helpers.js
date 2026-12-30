import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const tempDir = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bex-')));
export const isolate = () => { process.env.BEX_HOME = tempDir(); };

// A scripted model server: each request gets the next reply's server-sent events.
export async function mockModel(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      const reply = replies.shift();
      if (!reply) { res.writeHead(500); return res.end('no more replies'); }
      if (reply.status) { res.writeHead(reply.status, { 'retry-after': '0.01' }); return res.end('error'); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of reply) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

export const say = (text) => [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }];
export const call = (...calls) => [{
  choices: [{
    delta: { tool_calls: calls.map(([name, args, extra], index) => ({ index, id: `c${index}_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) }, ...extra })) },
    finish_reason: 'tool_calls'
  }]
}];
