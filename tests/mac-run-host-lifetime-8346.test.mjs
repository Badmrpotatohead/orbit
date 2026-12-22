import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
const require = createRequire(import.meta.url);
function request(env, token = env.ORBIT_AGENT_HOST_TOKEN) {
  return new Promise((resolveResult, reject) => {
    const socket = connect({ host: '127.0.0.1', port: Number(env.ORBIT_AGENT_HOST_PORT) });
    let result = '';
    socket.on('connect', () => socket.write(JSON.stringify({ kind: 'hook', action: 'post-commit', token }) + '\n'));
    socket.on('data', data => { result += data; });
    socket.on('error', reject);
    socket.on('close', () => resolveResult(result.split('\n').filter(Boolean).map(line => JSON.parse(line))));
  });
}
test('Mac run host survives launch-owner cleanup in its persistent PTY broker and ends with the PTY', { skip: process.platform !== 'darwin' }, async () => {
  const scratch = process.env.ORBIT_TEST_SOCKET_ROOT || tmpdir();
  mkdirSync(scratch, { recursive: true });
  const root = resolve(mkdtempSync(join(scratch, 'h-')));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 8346,
    hostHooks: { 'post-commit': { command: process.execPath, args: ['-e', 'process.stdout.write("guard-proof")'] } } });
  const broker = createAgentPtyBroker({ registryRoot: root, resolveHelperIdentity: async () => null });
  let child;
  try {
    await runtime.ready();
    assert.ok((await request(runtime.env)).some(value => value.exit && value.code === 0));
    const spec = await runtime.handoff();
    child = await broker.spawn({ command: '/bin/sh', args: ['-c', 'read line'], cwd: root,
      env: { PATH: process.env.PATH }, nodePtyEntry: require.resolve('node-pty'), agentHost: spec });
    assert.notEqual(child._workerPid, process.pid);
    await runtime.stop(); // the transient server's exact cleanup no longer owns the live endpoint
    const response = await request(runtime.env);
    assert.ok(response.some(value => value.exit && value.code === 0));
    assert.equal(response.filter(value => value.fd === 1).map(value => Buffer.from(value.data, 'base64').toString()).join(''), 'guard-proof');
    assert.match(JSON.stringify(await request(runtime.env, 'foreign-token')), /authorization failed/);
    const exited = new Promise(resolveExit => child.onExit(resolveExit));
    child.write('done\n');
    await exited;
    await assert.rejects(request(runtime.env), /ECONNREFUSED|ECONNRESET/);
    assert.equal(existsSync(runtime.scopeDir), false, 'the surviving broker retires the old server scope before delivering exit');
  } finally {
    child?.write('done\n');
    await broker.shutdownAndWait(5000, { forceIdleBroker: true });
    await runtime.stop(); runtime.close('test');
    rmSync(root, { recursive: true, force: true });
  }
});
