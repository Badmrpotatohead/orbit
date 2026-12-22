// Lane C guard (performance recovery): the agent-spawn heavy-op window must
// not run the linked-dependency hardlink mirror or the nested-repository
// inventory synchronously on the server event loop. Production evidence
// (2026-08-25, orbit.log): a 51.0s event-loop block attributed to
// agent-spawn:orbit:queue while q10954's worktree_preparation stage ran with
// a ~139s calibrated p95 — the synchronous node_modules mirror walk.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEPENDENCY_LINK_WORKER_CONCURRENCY,
  linkCanonicalDependenciesInWorker,
} from '../src/worktree-linked-dependencies.js';
import { provisionRunDependenciesAsync } from '../src/worktree-run-isolation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isolationSource = readFileSync(path.join(root, 'src', 'worktree-run-isolation.js'), 'utf8');
const snapshotSource = readFileSync(path.join(root, 'src', 'repository-snapshot.js'), 'utf8');

class FakeWorker extends EventEmitter {
  constructor(_url, { workerData } = {}) {
    super();
    this.workerData = workerData;
    FakeWorker.instances.push(this);
  }
  terminate() { return Promise.resolve(); }
}
FakeWorker.instances = [];

test('worker success resolves the linker result untouched', async () => {
  FakeWorker.instances = [];
  const pending = linkCanonicalDependenciesInWorker('C:/proj', 'C:/wt', { WorkerImpl: FakeWorker });
  const worker = FakeWorker.instances[0];
  assert.deepEqual(worker.workerData, { projectRoot: 'C:/proj', worktreePath: 'C:/wt' });
  const linked = { status: 'linked', linked: true, links: [{ kind: 'hardlink-mirror' }] };
  worker.emit('message', { ok: true, result: linked });
  assert.deepEqual(await pending, linked);
});

test('dependency mirror workers are bounded without serializing launches to one', async () => {
  FakeWorker.instances = [];
  const pending = ['one', 'two', 'three'].map(name => linkCanonicalDependenciesInWorker(
    `C:/proj-${name}`,
    `C:/wt-${name}`,
    { WorkerImpl: FakeWorker },
  ));
  assert.equal(DEPENDENCY_LINK_WORKER_CONCURRENCY, 2);
  assert.equal(FakeWorker.instances.length, 2);
  FakeWorker.instances[0].emit('message', { ok: true, result: { status: 'linked', linked: true, links: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(FakeWorker.instances.length, 3);
  FakeWorker.instances[1].emit('message', { ok: true, result: { status: 'linked', linked: true, links: [] } });
  FakeWorker.instances[2].emit('message', { ok: true, result: { status: 'linked', linked: true, links: [] } });
  assert.equal((await Promise.all(pending)).every(result => result.linked), true);
});

test('worker failure, crash, and nonzero exit all resolve as link_failed (no sync fallback, no throw)', async () => {
  for (const drive of [
    w => w.emit('message', { ok: false, error: 'walk exploded' }),
    w => w.emit('error', new Error('thread died')),
    w => w.emit('exit', 1),
    w => w.emit('exit', 0),
  ]) {
    FakeWorker.instances = [];
    const pending = linkCanonicalDependenciesInWorker('C:/proj', 'C:/wt', { WorkerImpl: FakeWorker });
    drive(FakeWorker.instances[0]);
    const result = await pending;
    assert.equal(result.status, 'link_failed');
    assert.equal(result.linked, false);
    assert.match(result.error, /hard-linked/);
  }
});

test('worker timeout resolves as link_failed', async () => {
  FakeWorker.instances = [];
  const result = await linkCanonicalDependenciesInWorker('C:/proj', 'C:/wt', {
    WorkerImpl: FakeWorker,
    timeoutMs: 20,
  });
  assert.equal(result.status, 'link_failed');
  assert.match(result.error, /timed out/);
});

test('a worker constructor failure resolves as link_failed instead of throwing into the launch', async () => {
  class ExplodingWorker { constructor() { throw new Error('no threads available'); } }
  const result = await linkCanonicalDependenciesInWorker('C:/proj', 'C:/wt', { WorkerImpl: ExplodingWorker });
  assert.equal(result.status, 'link_failed');
  assert.match(result.error, /failed to start/);
});

test('the REAL worker file loads and executes end-to-end', async () => {
  // Point it at a directory with no canonical dependency tree: the worker must
  // round-trip a structured refusal (not hang, not crash the harness).
  const result = await linkCanonicalDependenciesInWorker(
    path.join(root, 'tests', 'fixtures'),
    path.join(root, '.orbit', 'tmp', 'nonexistent-worktree-fixture'),
    { timeoutMs: 60_000 },
  );
  assert.ok(['link_failed', 'source_missing'].includes(result.status), `unexpected status ${result.status}`);
  assert.equal(result.linked, false);
});

test('provisionRunDependenciesAsync link mode AWAITS a promise-returning linker', async () => {
  // Pre-fix, the async path called the sync begin helper: a Promise return
  // value failed the status validation and produced link_failed. This test
  // passing proves the await landed.
  const linked = {
    status: 'linked', linked: true, source: 'C:/proj/node_modules', target: 'C:/wt/node_modules',
    error: null, kind: 'hardlink-mirror', links: [{ dependencyDir: 'node_modules', kind: 'hardlink-mirror' }],
  };
  const result = await provisionRunDependenciesAsync({
    projectRoot: path.join(root),
    worktreePath: path.join(root, '.orbit', 'tmp'),
    worktreeConfig: { dependencyMode: 'link' },
    linkDependencies: async () => linked,
    checkNativeModules: async () => ({ status: 'skipped', reason: 'test', modules: [] }),
  });
  assert.equal(result.mode, 'link');
  assert.equal(result.linked, true);
  assert.equal(result.metadata.dependencyLinkStatus, 'linked');
});

test('source shape: async provisioning defaults to the worker linker; snapshot inventory is async', () => {
  const sessionSource = readFileSync(path.join(root, 'src', 'session-worktree-isolation.js'), 'utf8');
  const serverSource = readFileSync(path.join(root, 'src', 'servers.js'), 'utf8');
  assert.match(sessionSource, /linkDependencies = linkCanonicalDependenciesInWorker/);
  assert.match(sessionSource, /await linkDependencies\(root, worktreePath\)/);
  assert.match(serverSource, /await linkCanonicalDependenciesInWorker\(projectPath, worktreePath\)/);
  assert.doesNotMatch(sessionSource + serverSource, /\blinkCanonicalDependencies\(/);
  assert.match(isolationSource, /linkDependencies = linkCanonicalDependenciesInWorker/);
  assert.match(isolationSource, /await beginLinkedDependencyProvisioningAsync\(/);
  assert.match(isolationSource, /DEPENDENCY_FINGERPRINT_WORKER_CONCURRENCY = 2/);
  assert.match(isolationSource, /task: \(\) => runDependencyTreeFingerprintAsync/);
  // The synchronous provisionRunDependencies (non-server callers) keeps the
  // in-process linker — only the server launch path pays a worker.
  assert.match(isolationSource, /linkDependencies = linkCanonicalDependencies,/);
  assert.match(snapshotSource, /async function nestedRepositoryInventory/);
  assert.match(snapshotSource, /await nestedRepositoryInventory\(/);
  assert.doesNotMatch(snapshotSource.slice(
    snapshotSource.indexOf('async function nestedRepositoryInventory'),
    snapshotSource.indexOf('async function captureRepositoryStateUnlocked'),
  ), /statSync|existsSync/);
});
