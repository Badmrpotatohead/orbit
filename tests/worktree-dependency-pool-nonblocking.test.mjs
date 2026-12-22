import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import {
  DEPENDENCY_POOL_WORKER_RESULT_MARKER,
  provisionDependencyPoolAsync,
} from '../src/worktree-run-isolation.js';

function fakeDb() {
  return {
    exec() {},
    prepare(sql) {
      if (String(sql).includes('SELECT * FROM worktree_dependency_pool')) {
        return { get: () => null };
      }
      return { run: () => ({ changes: 0 }), get: () => null, all: () => [] };
    },
  };
}

function delayedWorkerSpawn(counter) {
  return () => {
    counter.count += 1;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(_chunk, _encoding, done) { done(); } });
    setTimeout(() => {
      child.stdout.write(`${DEPENDENCY_POOL_WORKER_RESULT_MARKER}${JSON.stringify({
        ok: true,
        result: { mode: 'pool', provisioned: 1, slotLimit: 1 },
      })}\n`);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0, null);
    }, 40);
    return child;
  };
}

test('dependency pool provisioning yields the main event loop and coalesces same-project work', async () => {
  const counter = { count: 0 };
  const options = {
    db: fakeDb(),
    dbPath: 'C:/fake/queue.db',
    slug: 'orbit',
    projectRoot: 'C:/fake/orbit',
    baselineCommit: 'a'.repeat(40),
    worktreeConfig: {
      isolation: 'required',
      dependencyMode: 'pool',
      canarySlots: 1,
      provision: { command: 'npm', args: ['ci'], timeoutMs: 60_000 },
    },
    spawnImpl: delayedWorkerSpawn(counter),
    execPath: 'node',
  };

  let eventLoopAdvanced = false;
  setImmediate(() => { eventLoopAdvanced = true; });
  const first = provisionDependencyPoolAsync(options);
  const second = provisionDependencyPoolAsync(options);
  await new Promise(resolveWait => setTimeout(resolveWait, 10));

  assert.equal(eventLoopAdvanced, true);
  assert.equal(counter.count, 1);
  assert.deepEqual(await first, { mode: 'pool', provisioned: 1, slotLimit: 1 });
  assert.deepEqual(await second, { mode: 'pool', provisioned: 1, slotLimit: 1 });
});
