import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

import {
  RUNPOD_MCP_BRIDGE_PATH,
  buildRunpodMcpServer,
  checkRunpodMcpHealth,
  enumerateRunpodMcpToolsForOperator,
  ensureRunpodMcpServer,
} from '../src/runpod-mcp.js';

const require = createRequire(import.meta.url);
const {
  DEFAULT_RUNPOD_DISABLED_TOOLS,
  normalizeRunpodDisabledTools,
  readRunpodDisabledTools,
  isRunpodToolDisabled,
} = require('../src/runpod-mcp-policy.cjs');
const {
  mediateRunpodMcp,
  resolveRunpodApiKeyFromOrbit,
  spawnRunpodUpstream,
} = require('../src/runpod-mcp-bridge.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));

class CaptureWritable extends EventEmitter {
  constructor(returnValues = []) {
    super();
    this.returnValues = [...returnValues];
    this.writes = [];
    this.destroyed = false;
    this.writableEnded = false;
    this.endCount = 0;
  }

  write(bytes) {
    this.writes.push(Buffer.from(bytes));
    return this.returnValues.length ? this.returnValues.shift() : true;
  }

  end() {
    this.writableEnded = true;
    this.endCount += 1;
  }

  text() {
    return Buffer.concat(this.writes).toString('utf8');
  }
}

class FakeChild extends EventEmitter {
  constructor(stdin = new CaptureWritable()) {
    super();
    this.stdin = stdin;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
  }

  kill() {
    this.killed = true;
    return true;
  }
}

function createProxy(options = {}) {
  const parentInput = new PassThrough();
  const parentOutput = new CaptureWritable();
  const parentError = new CaptureWritable();
  const child = options.child || new FakeChild();
  const lifecycle = new EventEmitter();
  lifecycle.exitCode = undefined;
  const proxy = mediateRunpodMcp({
    child,
    parentInput,
    parentOutput,
    parentError,
    lifecycle,
    disabledTools: options.disabledTools || DEFAULT_RUNPOD_DISABLED_TOOLS,
    maxFrameBytes: options.maxFrameBytes,
    maxBufferBytes: options.maxBufferBytes,
  });
  return { parentInput, parentOutput, parentError, child, lifecycle, proxy };
}

test('RunPod registration uses the policy bridge and never serializes an API key', () => {
  const server = buildRunpodMcpServer();
  assert.deepEqual(server, {
    name: 'runpod',
    type: 'stdio',
    command: 'node',
    args: [RUNPOD_MCP_BRIDGE_PATH],
    env: {},
    managedBy: 'orbit',
    disabledTools: [...DEFAULT_RUNPOD_DISABLED_TOOLS],
  });
  assert.doesNotMatch(JSON.stringify(server), /RUNPOD_API_KEY|rp_/i);
});

test('policy defaults, explicit empty list, custom list, and malformed input obey frozen semantics', () => {
  const from = (config) => readRunpodDisabledTools('virtual-config.json', {
    readFile: () => JSON.stringify(config),
  });
  assert.deepEqual(from({ mcpServers: [{ name: 'runpod' }] }), [...DEFAULT_RUNPOD_DISABLED_TOOLS]);
  assert.deepEqual(from({ mcpServers: [{ name: 'runpod', disabledTools: [] }] }), []);
  assert.deepEqual(
    from({ mcpServers: [{ name: 'runpod', disabledTools: [' custom ', 'custom', 'Custom'] }] }),
    ['custom', 'Custom'],
  );
  assert.deepEqual(from({ mcpServers: [{ name: 'runpod', disabledTools: [42] }] }), [...DEFAULT_RUNPOD_DISABLED_TOOLS]);
  assert.deepEqual(readRunpodDisabledTools('missing.json', { readFile: () => { throw new Error('missing'); } }), [...DEFAULT_RUNPOD_DISABLED_TOOLS]);
  assert.equal(isRunpodToolDisabled('delete-tag', DEFAULT_RUNPOD_DISABLED_TOOLS), true);
  assert.equal(isRunpodToolDisabled('Delete-Tag', DEFAULT_RUNPOD_DISABLED_TOOLS), false);
});

test('policy validation rejects non-strings, empty names, and configured caps', () => {
  assert.deepEqual(normalizeRunpodDisabledTools([' one ', 'one', 'Two']), ['one', 'Two']);
  assert.throws(() => normalizeRunpodDisabledTools('one'), /array/);
  assert.throws(() => normalizeRunpodDisabledTools(['  ']), /empty/);
  assert.throws(() => normalizeRunpodDisabledTools([null]), /strings/);
  assert.throws(() => normalizeRunpodDisabledTools(['x'.repeat(257)]), /256/);
  assert.throws(() => normalizeRunpodDisabledTools(Array.from({ length: 129 }, (_, index) => `tool-${index}`)), /128/);
});

test('ensure preserves enabled false and disabledTools together, including explicit empty and custom lists', () => {
  const explicitEmpty = ensureRunpodMcpServer({
    mcpServers: [{ name: 'runpod', enabled: false, disabledTools: [] }],
  });
  assert.equal(explicitEmpty.config.mcpServers[0].enabled, false);
  assert.deepEqual(explicitEmpty.config.mcpServers[0].disabledTools, []);

  const custom = ensureRunpodMcpServer({
    mcpServers: [{ name: 'runpod', enabled: false, disabledTools: [' custom ', 'custom'] }],
  });
  assert.equal(custom.config.mcpServers[0].enabled, false);
  assert.deepEqual(custom.config.mcpServers[0].disabledTools, ['custom']);
  assert.deepEqual(ensureRunpodMcpServer(custom.config), { changed: false, config: custom.config });

  const migrated = ensureRunpodMcpServer({ mcpServers: [{ name: 'runpod', enabled: false }] });
  assert.deepEqual(migrated.config.mcpServers[0].disabledTools, [...DEFAULT_RUNPOD_DISABLED_TOOLS]);
  assert.equal(migrated.config.mcpServers[0].enabled, false);
});

test('registration repairs unsafe direct configuration without preserving its environment', () => {
  const repaired = ensureRunpodMcpServer({
    mcpServers: [{
      name: 'runpod',
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@runpod/mcp-server@latest'],
      env: { RUNPOD_API_KEY: 'unsafe' },
      disabledTools: [],
    }],
  });
  assert.equal(repaired.changed, true);
  assert.deepEqual(repaired.config.mcpServers[0].env, {});
  assert.equal(repaired.config.mcpServers[0].command, 'node');
  assert.deepEqual(repaired.config.mcpServers[0].disabledTools, []);
});

test('vault resolution uses only the localhost HTTP surface and no authorization header', async () => {
  let captured;
  const key = await resolveRunpodApiKeyFromOrbit({
    port: 4853,
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200, json: async () => ({ key: 'test-key' }) };
    },
  });
  assert.equal(key, 'test-key');
  assert.equal(captured.url, 'http://127.0.0.1:4853/vault/runpod');
  assert.equal(captured.init.method, 'GET');
  assert.equal(captured.init.headers, undefined);
});

test('upstream spawn uses the pinned local entry without npx or a shell', () => {
  let captured;
  spawnRunpodUpstream('test-key', {
    spawnImpl: (command, args, options) => {
      captured = { command, args, options };
      return {};
    },
  });
  assert.equal(captured.command, process.execPath);
  assert.match(captured.args[0], /node_modules[\\/]@runpod[\\/]mcp-server[\\/]dist[\\/]stdio\.mjs$/);
  assert.equal(captured.options.shell, false);
  assert.equal(captured.options.env.RUNPOD_API_KEY, 'test-key');
});

test('fragmented input and multiple frames per chunk are forwarded only as complete original frames', async () => {
  const { parentInput, child } = createProxy({ disabledTools: [] });
  const first = '{ "jsonrpc":"2.0", "id":1, "method":"initialize" }\r\n';
  const second = '{"jsonrpc":"2.0","method":"notifications/initialized"}\n';
  parentInput.write(first.slice(0, 19));
  await tick();
  assert.equal(child.stdin.text(), '');
  parentInput.write(first.slice(19) + second);
  await tick();
  assert.equal(child.stdin.text(), first + second);
});

test('allowed calls are forwarded byte-for-byte', async () => {
  const { parentInput, child } = createProxy();
  const frame = '{  "jsonrpc" : "2.0", "id" : 9, "method" : "tools/call", "params" : { "name" : "list-pods", "arguments" : {"n":1.00} } }\r\n';
  parentInput.write(frame);
  await tick();
  assert.equal(child.stdin.text(), frame);
});

test('denied call returns a minimal error with zero child writes', async () => {
  const { parentInput, parentOutput, child } = createProxy();
  parentInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'deny-1', method: 'tools/call', params: { name: 'delete-tag', arguments: { secret: 'never-echo' } } })}\n`);
  await tick();
  assert.equal(child.stdin.writes.length, 0);
  const response = JSON.parse(parentOutput.text().trim());
  assert.deepEqual(response, {
    jsonrpc: '2.0',
    id: 'deny-1',
    error: { code: -32601, message: 'Tool is disabled by Orbit policy.' },
  });
  assert.doesNotMatch(parentOutput.text(), /never-echo|delete-tag/);
});

test('denied notifications are dropped silently', async () => {
  const { parentInput, parentOutput, child } = createProxy();
  parentInput.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'delete-endpoint', arguments: {} } })}\n`);
  await tick();
  assert.equal(child.stdin.writes.length, 0);
  assert.equal(parentOutput.writes.length, 0);
});

test('tools/list filtering requires correlated numeric and string request IDs', async () => {
  const { parentInput, parentOutput, child, proxy } = createProxy();
  parentInput.write('{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}\n');
  parentInput.write('{"jsonrpc":"2.0","id":"list-s","method":"tools/list","params":{}}\n');
  await tick();
  assert.equal(proxy.pendingMethods.get(7), 'tools/list');
  assert.equal(proxy.pendingMethods.get('list-s'), 'tools/list');

  child.stdout.write('{"jsonrpc":"2.0","id":7,"result":{"tools":[{"name":"list-pods"},{"name":"delete-tag"}]}}\n');
  child.stdout.write('{"jsonrpc":"2.0","id":"list-s","result":{"tools":[{"name":"delete-endpoint"},{"name":"get-pod"}]}}\n');
  await tick();
  const responses = parentOutput.text().trim().split('\n').map(JSON.parse);
  assert.deepEqual(responses[0].result.tools.map((tool) => tool.name), ['list-pods']);
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), ['get-pod']);
  assert.equal(proxy.pendingMethods.size, 0);
});

test('unrelated responses containing result.tools pass through unchanged', async () => {
  const { parentInput, parentOutput, child } = createProxy();
  const request = '{"jsonrpc":"2.0","id":4,"method":"custom/read"}\n';
  const response = '{ "jsonrpc":"2.0", "id":4, "result":{"tools":[{"name":"delete-tag"}]}, "n":1.00 }\r\n';
  parentInput.write(request);
  await tick();
  child.stdout.write(response);
  await tick();
  assert.equal(parentOutput.text(), response);
});

test('client batches are rejected before any request can reach the child', async () => {
  const { parentInput, parentOutput, child } = createProxy();
  parentInput.write('[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete-tag"}}]\n');
  await tick();
  assert.equal(child.stdin.writes.length, 0);
  const response = JSON.parse(parentOutput.text().trim());
  assert.equal(response.error.code, -32600);
  assert.match(response.error.message, /batch/i);
});

test('malformed and oversized frames recover at the next newline without desynchronizing', async () => {
  const { parentInput, parentOutput, child } = createProxy({
    disabledTools: [],
    maxFrameBytes: 80,
    maxBufferBytes: 80,
  });
  parentInput.write('not-json\n');
  parentInput.write(`${'x'.repeat(120)}\n`);
  const good = '{"jsonrpc":"2.0","id":3,"method":"ping"}\n';
  parentInput.write(good);
  await tick();
  assert.equal(child.stdin.text(), good);
  const errors = parentOutput.text().trim().split('\n').map(JSON.parse);
  assert.equal(errors.length, 2);
  assert.equal(errors[0].error.code, -32700);
  assert.match(errors[1].error.message, /exceeds/i);
});

test('child stdin backpressure queues later frames until drain', async () => {
  const stdin = new CaptureWritable([false, true]);
  const child = new FakeChild(stdin);
  const { parentInput } = createProxy({ child, disabledTools: [] });
  const first = '{"jsonrpc":"2.0","id":1,"method":"one"}\n';
  const second = '{"jsonrpc":"2.0","id":2,"method":"two"}\n';
  parentInput.write(first + second);
  await tick();
  assert.equal(stdin.writes.length, 1);
  stdin.emit('drain');
  await tick();
  assert.equal(stdin.text(), first + second);
});

test('parent close ends child stdin and child exit code is forwarded without hanging', async () => {
  const { parentInput, child, lifecycle } = createProxy({ disabledTools: [] });
  parentInput.end();
  await tick();
  assert.equal(child.stdin.writableEnded, true);
  child.emit('exit', 7, null);
  await tick();
  assert.equal(lifecycle.exitCode, 7);
});

test('termination signals kill the child', async () => {
  const { child, lifecycle } = createProxy({ disabledTools: [] });
  lifecycle.emit('SIGTERM');
  await tick();
  assert.equal(child.killed, true);
});

test('child stderr remains separate from JSON-RPC stdout', async () => {
  const { child, parentOutput, parentError } = createProxy({ disabledTools: [] });
  child.stderr.write('upstream diagnostic\n');
  await tick();
  assert.equal(parentOutput.text(), '');
  assert.equal(parentError.text(), 'upstream diagnostic\n');
});

test('operator enumeration is separate and returns the unfiltered upstream list', async () => {
  const child = new FakeChild();
  child.stdin.on('newListener', () => {});
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (bytes) => {
    const accepted = originalWrite(bytes);
    const message = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (message.method === 'initialize') {
      queueMicrotask(() => child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\n'));
    } else if (message.method === 'tools/list') {
      queueMicrotask(() => child.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"delete-tag"},{"name":"list-pods"}]}}\n'));
    }
    return accepted;
  };
  const result = await enumerateRunpodMcpToolsForOperator({
    timeoutMs: 1_000,
    resolveApiKey: async () => 'test-key',
    spawnUpstream: () => child,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.toolNames, ['delete-tag', 'list-pods']);
});

test('RunPod health checks return a legible degraded result without blocking startup', async () => {
  const child = new FakeChild();
  const healthPromise = checkRunpodMcpHealth({ timeoutMs: 1_000, spawnImpl: () => child });
  child.emit('error', new Error('launch failed'));
  const health = await healthPromise;
  assert.equal(health.ok, false);
  assert.equal(health.reason, 'launch_failed');
  assert.match(health.message, /unavailable until this is resolved/i);
});
