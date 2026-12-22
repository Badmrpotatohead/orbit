import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  activeMcpToolCallCountFromHealth,
  recentMcpClientSessionCountFromHealth,
  restartServer,
  runningSessionCountFromHealth,
} from '../src/server-manager.js';

const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const managerSource = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
const mcpSource = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('health payload reports the active coding-session count defensively', () => {
  assert.equal(runningSessionCountFromHealth({ queue_runner: { runningSessions: 3 } }), 3);
  assert.equal(runningSessionCountFromHealth({ queue_runner: { runningSessions: 1, activeSessions: 4 } }), 4);
  assert.equal(runningSessionCountFromHealth({ queue_runner: { runningSessions: 0 } }), 0);
  assert.equal(runningSessionCountFromHealth({ queue_runner: { runningSessions: -1 } }), 0);
  assert.equal(runningSessionCountFromHealth({}), 0);
});

test('health payload reports in-flight external MCP tool calls defensively', () => {
  assert.equal(activeMcpToolCallCountFromHealth({ mcp_activity: { activeToolCalls: 3 } }), 3);
  assert.equal(activeMcpToolCallCountFromHealth({ mcp_activity: { activeToolCalls: -1 } }), 0);
  assert.equal(activeMcpToolCallCountFromHealth({}), 0);
});

test('health payload reports recently active MCP clients defensively', () => {
  assert.equal(recentMcpClientSessionCountFromHealth({ mcp_activity: { recentClientSessions: 2 } }), 2);
  assert.equal(recentMcpClientSessionCountFromHealth({ mcp_activity: { recentClientSessions: -1 } }), 0);
  assert.equal(recentMcpClientSessionCountFromHealth({}), 0);
});

test('a reachable server with active sessions refuses restart', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { queue_runner: { runningSessions: 2 } };
    },
  });
  try {
    const result = await restartServer();
    assert.deepEqual(result, {
      ok: false,
      error: 'Restart blocked: 2 coding sessions are still running.',
      runningSessions: 2,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a reachable server with an in-flight MCP call refuses restart', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return {
        queue_runner: { runningSessions: 0 },
        mcp_activity: { activeToolCalls: 1 },
      };
    },
  });
  try {
    const result = await restartServer();
    assert.deepEqual(result, {
      ok: false,
      error: 'Restart blocked: 1 Orbit MCP tool call is still running.',
      runningSessions: 0,
      activeMcpToolCalls: 1,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a reachable server with recently active MCP clients refuses transport-destructive restart', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return {
        queue_runner: { runningSessions: 0 },
        mcp_activity: { activeToolCalls: 0, recentClientSessions: 2 },
      };
    },
  });
  try {
    const result = await restartServer();
    assert.deepEqual(result, {
      ok: false,
      error: 'Restart blocked: 2 recently active Orbit MCP clients are connected. Use the app restart, which preserves the server, or close the Codex/ChatGPT clients first.',
      runningSessions: 0,
      activeMcpToolCalls: 0,
      recentMcpClientSessions: 2,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MCP tool-call activity is counted through response completion and exposed live in health', () => {
  assert.match(mcpSource, /rpcMethod === 'tools\/call'[\s\S]*?beginMcpToolCall\(sessionId\)/);
  assert.match(mcpSource, /res\.once\('finish', releaseMcpToolCall\)/);
  assert.match(mcpSource, /res\.once\('close', releaseMcpToolCall\)/);
  assert.match(mcpSource, /getMcpActivitySnapshot/);
  assert.match(mcpSource, /recentClientSessions/);
  assert.match(serverSource, /payload\.mcp_activity = _mcpActivitySnapshotProvider\(\)/);
});

test('manual app relaunch preserves and releases the server for adoption', () => {
  assert.match(mainSource, /ipcMain\.on\('app:restart',\s*\(\)\s*=>\s*\{\s*relaunchPreservingServer\(\);\s*\}\)/);
  assert.match(mainSource, /if \(_preserveServerForRelaunch\)[\s\S]*?releaseServerForRelaunch\(\)/);
  assert.match(managerSource, /export function releaseServerForRelaunch\(\)[\s\S]*?child\.unref\(\)/);
});

test('server restart checks active sessions before any stop or force kill', () => {
  const start = managerSource.indexOf('export async function restartServer(');
  const end = managerSource.indexOf('\n/**', start + 1);
  assert.notEqual(start, -1);
  const restartBlock = managerSource.slice(start, end);
  const guardAt = restartBlock.indexOf('getRestartBlockers()');
  const gracefulStopAt = restartBlock.indexOf('await stopServer()');
  const forceGuardAt = restartBlock.indexOf('await settleManagedServerBeforeStart()');
  assert.ok(guardAt >= 0, 'restart must inspect active sessions');
  assert.ok(gracefulStopAt > guardAt, 'active-session guard must run before graceful stop');
  assert.ok(forceGuardAt >= 0, 'forced replacement uses the HTTP and durable-owner guard');
  assert.doesNotMatch(restartBlock, /await killServerAsync\(/, 'force restart cannot bypass the replacement guard');
  assert.match(restartBlock, /return \{ ok: false, error, runningSessions \}/);
});

test('wake restart returns conflict instead of claiming active sessions were restarted', () => {
  assert.match(mainSource, /if \(result\?\.ok === false\)[\s\S]*?res\.writeHead\(409/);
});
