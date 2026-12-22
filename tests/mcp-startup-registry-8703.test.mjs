import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import express from 'express';

test('the MCP startup registry registers every built-in tool without errors', async (t) => {
  mkdirSync('.orbit/tmp', { recursive: true });
  process.env.ORBIT_CONFIG_DIR = mkdtempSync(resolve('.orbit/tmp/mcp-registry-8703-'));
  const config = { settings: {}, projects: {}, tokens: [] };
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));
  const { initQueue } = await import('../src/queue.js');
  await initQueue();
  const { mountMcpServer } = await import('../src/mcp-server.js');
  const errors = t.mock.method(console, 'error', () => {});
  const info = t.mock.method(console, 'log', () => {});
  try {
    mountMcpServer({
      app: express(), config, pkg: { version: 'test' }, _qaRegistry: {}, activeCodeProcesses: new Map(),
      _internalServerToken: 'fixture-internal-only', isLocalhost: () => true,
      getRemoteMcpDevBypassStatus: () => ({ active: false }), getCachedOauthSecret: () => null,
      _getMcpDiscoveryUrls: () => ({}), getLocalNodeName: () => 'test',
    });
    const failures = errors.mock.calls.map(call => String(call.arguments[0])).filter(message => message.includes('Tool registration FAILED'));
    assert.deepEqual(failures, []);
    assert.ok(info.mock.calls.some(call => /\[MCP\] [1-9]\d* tools registered successfully, 0 failed/.test(call.arguments[0])));
  } finally {
    errors.mock.restore();
    info.mock.restore();
  }
});
