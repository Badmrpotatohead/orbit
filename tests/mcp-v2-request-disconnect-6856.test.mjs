import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { isMcpRequestDisconnected } from '../src/mcp-server.js';

test('MCP v2 POST survives an async middleware hop when only req.destroyed is true', async (t) => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('async function handleMcpPost'), source.indexOf('// ── MCP v2 remote auth gate'));
  assert.match(handler, /let requestDisconnected = Boolean\(req\.aborted \|\| res\.destroyed \|\| res\.writableEnded\)/);
  assert.doesNotMatch(handler, /requestDisconnected = Boolean\([^\n]*req\.destroyed/);
  assert.doesNotMatch(handler, /if \([^\n]*req\.destroyed[^\n]*\) return/);

  const app = express();
  app.use(express.json());
  app.use('/mcp-v2', async (req, _res, next) => {
    await new Promise((resolve) => setImmediate(resolve));
    Object.defineProperty(req, 'destroyed', { configurable: true, value: true });
    next();
  });

  let guardFired = false;
  app.post('/mcp-v2', (req, res) => {
    assert.equal(req.destroyed, true);
    assert.equal(req.aborted, false);
    assert.equal(res.destroyed, false);
    assert.equal(res.writableEnded, false);
    if (isMcpRequestDisconnected(req, res)) {
      guardFired = true;
      return;
    }
    res.json({ ok: true, method: req.body.method });
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, method: 'ping' });
  assert.equal(guardFired, false);
});
