import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createAgentHostRuntime } from '../src/agent-host-runtime.js';
import { nodeRuntimePath } from '../src/linked-worktree-git-boundary.js';

for (const signal of ['SIGTERM', 'SIGINT']) test(`#8401 host client ${signal} waits for cleanup and exit before releasing its exclusive provider`, async t => {
  const children = [];
  const host = createAgentHostRuntime({ executionRoot: process.cwd(), profileDirs: [], maxAttempts: 0, browsers: [],
    hooks: { postgres: { command: 'fixed-native-fixture', args: [], interactive: true, exclusive: true } },
    spawnChild() {
      const child = new EventEmitter();
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kills: 0 });
      child.stdio = [child.stdin, child.stdout, child.stderr];
      child.kill = () => {
        child.kills++;
        if (child.kills === 1) child.stdout.write('CLEANUP_WAITING\n');
        else { child.exitCode = 1; child.emit('close', 1, 'SIGTERM'); }
        return true;
      };
      child.stdin.once('data', data => {
        assert.equal(data.toString(), 'finish-cleanup\n');
        child.stdout.write('{"cleaned":true}\n');
        child.exitCode = 0; child.emit('close', 0, null);
      });
      children.push(child);
      setImmediate(() => child.stdout.write('PROVIDER_READY\n'));
      return child;
    } });
  await host.ready;
  t.after(() => host.close());
  // The second normal invocation proves the exclusive capability was released
  // by the host's existing child-close owner, after its cleanup receipt.
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = spawn(nodeRuntimePath(), [resolve('scripts/orbit-agent-host.mjs'), 'hook', 'postgres'], {
      env: { ...process.env, ...host.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '', signalled = false, cleanupAllowed = false;
    client.stdin.on('error', error => { errors += error.message; });
    client.stderr.on('data', data => { errors += data; });
    client.stdout.on('data', data => {
      output += data;
      if (!signalled && output.includes('PROVIDER_READY')) { signalled = true; client.kill(signal); }
      if (!cleanupAllowed && output.includes('CLEANUP_WAITING')) {
        cleanupAllowed = true;
        // A real round trip after the signal is required to finish cleanup.
        // Closing the transport early interrupts the provider and loses it.
        client.stdin.write('finish-cleanup\n');
      }
    });
    const [code, exitSignal] = await once(client, 'close');
    assert.equal(code, 0, `${output}\n${errors}`);
    assert.equal(exitSignal, null);
    assert.match(output, /\{"cleaned":true\}/);
    assert.equal(children[attempt].kills, 1, 'disconnect must not interrupt cleanup with another signal');
  }
  assert.equal(children.length, 2);
});
