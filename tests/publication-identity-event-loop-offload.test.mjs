import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { afterEach } from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  PUBLICATION_SHADOW_EVENTS,
  _resetSerializationIdentityCacheForTests,
  createPublicationShadowRuntime,
  ensurePublicationShadowSchema,
  resolveRepositorySerializationIdentityAsync,
} from '../src/publication-shadow.js';
import {
  configurePublicationShadowRuntime,
  observeStalledFinalizingSweep,
  observeTerminalProjection,
  resetPublicationShadowRuntimeForTests,
} from '../src/publication-shadow-adapters.js';
import {
  authorizePublicationMutation,
  completePublicationMutation,
  configurePublicationWriterGateRuntime,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function identity(repositoryPath) {
  return {
    ok: true,
    status: 'resolved',
    repositoryPath,
    repositoryIdentity: `git-common-dir:${'9'.repeat(64)}`,
    comparisonKey: 'c:/publication-fixture/.git',
    gitCommonDir: 'C:/publication-fixture/.git',
    bare: false,
  };
}

afterEach(() => {
  resetPublicationShadowRuntimeForTests();
  resetPublicationWriterGateRuntimeForTests();
  _resetSerializationIdentityCacheForTests();
});

test('cold writer authorization returns fail-closed while async identity hydration leaves the loop responsive', async () => {
  const db = new DatabaseSync(':memory:');
  const gate = deferred();
  const repositoryPath = 'C:/publication-fixture';
  let resolverCalls = 0;
  try {
    configurePublicationWriterGateRuntime({
      db,
      projects: { fixture: { path: repositoryPath } },
      identityResolver: async ({ repositoryPath: root }) => {
        resolverCalls += 1;
        await gate.promise;
        return identity(root);
      },
    });

    let immediateRan = false;
    setImmediate(() => { immediateRan = true; });
    const cold = authorizePublicationMutation({ repositoryPath, writerSite: 'queue:setVerdict:shipped' });
    assert.equal(cold.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    assert.equal(cold.reason, 'repository identity hydration pending');
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(immediateRan, true, 'cold authorization must yield instead of waiting on repository I/O');
    assert.equal(resolverCalls, 1);

    gate.resolve();
    await waitForPublicationWriterGateHydration();
    const warm = authorizePublicationMutation({ repositoryPath, writerSite: 'queue:setVerdict:shipped' });
    assert.equal(warm.result, WRITER_GATE_RESULTS.LEGACY_PERMIT);
    completePublicationMutation(warm, 'fixture-complete');
  } finally {
    gate.resolve();
    await waitForPublicationWriterGateHydration().catch(() => {});
    db.close();
  }
});

test('64 cold terminal-verdict and stranded-sweep observations return immediately and share one hydration', async () => {
  const db = new DatabaseSync(':memory:');
  const hydration = deferred();
  const repositoryPath = join(tmpdir(), 'orbit-publication-cold-stress');
  let resolverCalls = 0;
  try {
    ensurePublicationShadowSchema(db);
    const hydrateIdentity = input => resolveRepositorySerializationIdentityAsync({
      ...input,
      identityResolver: async ({ repositoryPath: root }) => {
        resolverCalls += 1;
        await hydration.promise;
        return {
          ok: true,
          status: 'resolved',
          repositoryPath: root,
          gitCommonDir: join(root, '.git'),
          bare: false,
        };
      },
    });
    const runtime = createPublicationShadowRuntime({ db, enabled: true, hydrateIdentity });
    configurePublicationShadowRuntime(runtime);
    const productionResult = Object.freeze({ ok: true });
    const base = {
      repositoryPath,
      project: 'orbit',
      queueRowId: 11275,
      attemptId: 'attempt-1',
      candidateCommit: A,
      targetRemote: 'origin',
      targetRef: 'refs/heads/master',
      baselineCommit: B,
      productionResult,
    };

    let timerRan = false;
    setTimeout(() => { timerRan = true; }, 0);
    for (let index = 0; index < 64; index += 1) {
      const adapter = index % 2 === 0 ? observeTerminalProjection : observeStalledFinalizingSweep;
      const eventType = index % 2 === 0
        ? PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED
        : PUBLICATION_SHADOW_EVENTS.RECOVERY_OBSERVED;
      assert.equal(adapter({
        ...base,
        eventType,
        observationKey: `cold-stress:${index}`,
      }), productionResult);
    }
    assert.equal(resolverCalls, 0, 'adapter calls must not enter hydration on the request stack');
    await new Promise(resolveWait => setTimeout(resolveWait, 0));
    assert.equal(timerRan, true, 'unrelated timers must run while cold observations are deferred');
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(resolverCalls, 1, 'all cold observations must join one repository hydration');

    hydration.resolve();
    await hydrateIdentity({ repositoryPath });
    observeTerminalProjection({
      ...base,
      eventType: PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED,
      observationKey: 'warm-terminal',
    });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM publication_shadow_events WHERE observation_key = 'warm-terminal'").get().count, 1);
  } finally {
    hydration.resolve();
    db.close();
  }
});

test('an expired verified writer identity permits the mutation while one off-thread refresh runs', async () => {
  const db = new DatabaseSync(':memory:');
  const refresh = deferred();
  const repositoryPath = 'C:/publication-expiry-fixture';
  let resolverCalls = 0;
  try {
    configurePublicationWriterGateRuntime({
      db,
      projects: { fixture: { path: repositoryPath } },
      identityResolver: async ({ repositoryPath: root }) => {
        resolverCalls += 1;
        if (resolverCalls > 1) await refresh.promise;
        return identity(root);
      },
    });
    await waitForPublicationWriterGateHydration();
    const runtime = publicationWriterGateRuntime();
    const key = [...runtime.identityExpiresAt.keys()][0];
    runtime.identityExpiresAt.set(key, 0);

    const authorization = authorizePublicationMutation({
      repositoryPath,
      writerSite: 'queue:setVerdict:shipped',
      mutationIdentity: 'expiry-boundary-mutation',
    });
    assert.equal(authorization.result, WRITER_GATE_RESULTS.LEGACY_PERMIT);
    completePublicationMutation(authorization, 'fixture-complete');
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(resolverCalls, 2, 'expiry should launch exactly one background refresh');

    refresh.resolve();
    await waitForPublicationWriterGateHydration();
  } finally {
    refresh.resolve();
    await waitForPublicationWriterGateHydration().catch(() => {});
    db.close();
  }
});

test('startup repository identity hydration is serial instead of filling the Git pool', async () => {
  const db = new DatabaseSync(':memory:');
  const release = deferred();
  let active = 0;
  let maxActive = 0;
  let resolverCalls = 0;
  try {
    const projects = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
      `project-${index}`,
      { path: `C:/publication-startup-${index}` },
    ]));
    configurePublicationWriterGateRuntime({
      db,
      projects,
      identityResolver: async ({ repositoryPath: root }) => {
        resolverCalls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await release.promise;
        active -= 1;
        return {
          ...identity(root),
          repositoryIdentity: `git-common-dir:${String(resolverCalls).padStart(64, '0')}`,
          comparisonKey: `${root.toLowerCase()}/.git`,
          gitCommonDir: `${root}/.git`,
        };
      },
    });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(resolverCalls, 1, 'only one background identity may start before it settles');
    release.resolve();
    await waitForPublicationWriterGateHydration();
    assert.equal(resolverCalls, 8);
    assert.equal(maxActive, 1);
  } finally {
    release.resolve();
    await waitForPublicationWriterGateHydration().catch(() => {});
    db.close();
  }
});

test('publication request paths have no synchronous Git resolver or microtask detachment escape hatch', () => {
  const shadow = readFileSync(new URL('../src/publication-shadow.js', import.meta.url), 'utf8');
  const adapters = readFileSync(new URL('../src/publication-shadow-adapters.js', import.meta.url), 'utf8');
  const writerGate = readFileSync(new URL('../src/publication-writer-gate.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../src/git-executor-worker.js', import.meta.url), 'utf8');
  const admissionCli = readFileSync(new URL('../scripts/admit-authority-lane.mjs', import.meta.url), 'utf8');

  for (const [name, source] of [['publication-shadow', shadow], ['publication-shadow-adapters', adapters], ['publication-writer-gate', writerGate]]) {
    assert.doesNotMatch(source, /defaultPublishRunGit|spawnSync\s*\(/, `${name} must not own synchronous Git`);
  }
  assert.doesNotMatch(adapters, /queueMicrotask\s*\(/, 'shadow work must yield out of the request turn');
  assert.match(adapters, /setImmediate\s*\(/);
  const cacheOnlyRegion = shadow.slice(
    shadow.indexOf('export function resolveRepositorySerializationIdentityCached'),
    shadow.indexOf('export function _resetSerializationIdentityCacheForTests'),
  );
  assert.doesNotMatch(cacheOnlyRegion, /existsSync|realpathSync|defaultPublishRunGit|spawnSync/);
  assert.match(worker, /resolve-repository-serialization-identity/);
  assert.match(worker, /rev-parse['"], ['"]--is-bare-repository/);
  assert.match(worker, /rev-parse['"], ['"]--git-common-dir/);
  assert.match(admissionCli, /resolveRepositorySerializationIdentity\(\{ repositoryPath, runGit \}\)/);
});
