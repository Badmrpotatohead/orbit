#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from '../../src/managed-child-process.js';
import { createServer as createTcpServer, connect as connectTcp } from 'node:net';
import { createInterface } from 'node:readline';

if (process.platform !== 'win32') throw new Error('The Phase 7E2 controller harness must run on Windows.');
const distributions = process.argv.slice(2);
if (distributions.length < 1 || distributions.length > 2) {
  throw new Error('usage: run-phase7e2-final-matrix.mjs <disposable-ubuntu> [second-disposable-ubuntu]');
}

async function controllerOperations(ready) {
  const forwardingSockets = new Set();
  const forwarder = createTcpServer((client) => {
    const upstream = connectTcp({ host: ready.address, port: ready.port });
    forwardingSockets.add(client);
    forwardingSockets.add(upstream);
    client.once('close', () => forwardingSockets.delete(client));
    upstream.once('close', () => forwardingSockets.delete(upstream));
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise((resolveListen, rejectListen) => {
    forwarder.once('error', rejectListen);
    forwarder.listen(0, '127.0.0.1', resolveListen);
  });
  const localPort = forwarder.address().port;
  const headers = {
    authorization: `Bearer ${ready.token}`,
    'x-controller-node-id': ready.controllerNodeId,
    'x-controller-platform': 'win32',
  };
  const call = async (path, method = 'GET') => {
    const response = await fetch(`http://127.0.0.1:${localPort}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    const value = await response.json();
    assert.equal(response.ok, true, `${path}: ${JSON.stringify(value)}`);
    assert.equal(value.ok, true, `${path}: ${JSON.stringify(value)}`);
    return value;
  };
  let snapshot;
  let fileGit;
  let command;
  let release;
  let editor;
  let server;
  let browser;
  try {
    snapshot = await call('/snapshot');
    fileGit = await call('/file-git', 'POST');
    command = await call('/command', 'POST');
    release = await call('/release');
    editor = await call('/editor');
    server = await call('/server');
    browser = await call('/browser');
  } finally {
    for (const socket of forwardingSockets) socket.destroy();
    await new Promise((resolveClose) => forwarder.close(resolveClose));
  }
  assert.equal(snapshot.authority, 'linux');
  assert.equal(fileGit.operation, 'file.write+git.mutate');
  assert.equal(command.mode, 'exec');
  assert.equal(release.commandMode, 'exec');
  assert.equal(editor.adapter, 'non-visible-controlled-acceptor');
  assert.equal(editor.visibleWindowLaunched, false);
  assert.equal(server.readiness, 'ready');
  assert.equal(browser.adapter, 'safe-browser-acceptor');
  assert.equal(browser.visibleWindowLaunched, false);
  return {
    authenticated: true,
    controllerRuntime: process.version,
    controllerPlatform: process.platform,
    forwarding: {
      bindClass: 'loopback',
      localPort,
      authorityPort: ready.port,
      controllerOwned: true,
    },
    allPassed: true,
    snapshot,
    fileGit,
    command,
    release,
    editor,
    server,
    browser,
  };
}

async function runDistribution(name) {
  const child = spawn('wsl.exe', [
    '--distribution', name,
    '--user', 'root',
    '--exec',
    '/usr/local/lib/orbit-phase7e2/bin/node',
    '/var/tmp/orbit-phase7e2/source/scripts/wsl-node/phase7e2-linux-matrix.mjs',
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  const reader = createInterface({ input: child.stdout, terminal: false });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`${name} matrix failed (${code}): ${stderr}`));
      else resolve();
    });
  });
  let finalEvidence = null;
  for await (const line of reader) {
    const message = JSON.parse(line);
    if (message.event === 'controller_ready') {
      process.stderr.write(`${name}: controller ${message.phase}\n`);
      child.stdin.write(`${JSON.stringify(await controllerOperations(message))}\n`);
    } else if (message.event === 'matrix_complete') {
      process.stderr.write(`${name}: matrix complete\n`);
      finalEvidence = message.evidence;
    }
  }
  await completed;
  assert.ok(finalEvidence, `${name} did not emit final evidence`);
  return finalEvidence;
}

const results = {};
for (const name of distributions) {
  const proof = await runDistribution(name);
  results[proof.ubuntuVersion] = proof;
}
if (distributions.length === 2) {
  assert.deepEqual(Object.keys(results).sort(), ['22.04', '24.04']);
}
process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  verdict: 'PASS',
  distributions: results,
}, null, 2)}\n`);
