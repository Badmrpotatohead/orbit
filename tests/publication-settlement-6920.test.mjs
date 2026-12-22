import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach } from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  _resetSerializationIdentityCacheForTests,
  invalidateRepositorySerializationIdentity,
  resolveRepositorySerializationIdentityAsync,
} from '../src/publication-shadow.js';
import {
  LANE_MODES,
  WRITER_GATE_RESULTS,
  authorizePublicationMutation,
  completePublicationMutation,
  configurePublicationWriterGateRuntime,
  publicationWriterGateRuntime,
  refreshPublicationWriterLaneForConfiguredProject,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
} from '../src/publication-writer-gate.js';
import { persistQueueStatusWithObservableOutcome } from '../src/server.js';

function resolvedIdentity(repositoryPath) {
  return {
    ok: true,
    status: 'resolved',
    repositoryPath,
    repositoryIdentity: `git-common-dir:${'6'.repeat(64)}`,
    comparisonKey: 'c:/qubic-fixture/.git',
    gitCommonDir: 'C:/qubic-fixture/.git',
    bare: false,
  };
}

afterEach(async () => {
  await waitForPublicationWriterGateHydration().catch(() => {});
  resetPublicationWriterGateRuntimeForTests();
  _resetSerializationIdentityCacheForTests();
});

test('a refused terminal write is returned to its caller and fails a running row closed', () => {
  const calls = [];
  const refusal = {
    applied: false,
    rejected: true,
    reason: 'publication-writer-gate-identity_contradiction',
    row: { id: 6920, status: 'running', verdict: null },
  };
  const fallback = {
    applied: true,
    changed: true,
    row: { id: 6920, status: 'failed', verdict: 'failed' },
  };

  const observed = persistQueueStatusWithObservableOutcome({
    id: 6920,
    status: 'completed',
    normalizeVerdict: status => status === 'completed' ? 'shipped' : status,
    setVerdict: (_id, verdict, options) => {
      calls.push({ verdict, options });
      return verdict === 'shipped' ? refusal : fallback;
    },
    updateStatus: () => assert.fail('terminal verdicts must not use the raw status writer'),
  });

  assert.equal(observed.verdict, 'shipped');
  assert.equal(observed.result.applied, false, 'the requested shipped verdict remains observably refused');
  assert.equal(observed.result.reason, refusal.reason);
  assert.strictEqual(observed.result.settlementFallback, fallback);
  assert.equal(observed.result.row.status, 'failed');
  assert.deepEqual(calls.map(call => call.verdict), ['shipped', 'failed']);
  assert.equal(calls[1].options.evidence.writer, 'server.queueUpdateStatus-publication-refusal');
});

test('configured publication identity recovers after the project becomes a Git repository', async () => {
  const db = new DatabaseSync(':memory:');
  const repositoryPath = 'C:/qubic-fixture';
  let repositoryReady = false;
  try {
    configurePublicationWriterGateRuntime({
      db,
      projects: { qubic: { path: repositoryPath } },
      identityResolver: async ({ repositoryPath: root }) => repositoryReady
        ? resolvedIdentity(root)
        : { ok: false, status: 'missing-dot-git', repositoryPath: root },
    });
    await waitForPublicationWriterGateHydration();

    const refused = authorizePublicationMutation({
      repositoryPath,
      writerSite: 'queue:setVerdict:shipped',
    });
    assert.equal(refused.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);

    repositoryReady = true;
    const refreshed = await refreshPublicationWriterLaneForConfiguredProject({
      project: 'qubic',
      repositoryPath,
    });
    assert.equal(refreshed.ok, true);

    const accepted = authorizePublicationMutation({
      repositoryPath,
      writerSite: 'queue:setVerdict:shipped',
    });
    assert.equal(accepted.result, WRITER_GATE_RESULTS.LEGACY_PERMIT);
    completePublicationMutation(accepted, 'qubic-themed-build-settled');
  } finally {
    db.close();
  }
});

test('topology invalidation evicts a cached missing-repository identity', async () => {
  const repositoryPath = 'C:/qubic-cache-fixture';
  let repositoryReady = false;
  let resolverCalls = 0;
  const resolveIdentity = () => resolveRepositorySerializationIdentityAsync({
    repositoryPath,
    identityResolver: async ({ repositoryPath: root }) => {
      resolverCalls += 1;
      return repositoryReady
        ? { ...resolvedIdentity(root), comparisonKey: 'c:/qubic-cache-fixture/.git' }
        : { ok: false, status: 'missing-dot-git', repositoryPath: root };
    },
  });

  assert.equal((await resolveIdentity()).status, 'missing-dot-git');
  repositoryReady = true;
  assert.equal((await resolveIdentity()).status, 'missing-dot-git', 'negative identity remains cached before explicit topology invalidation');
  assert.equal(resolverCalls, 1);
  assert.equal(invalidateRepositorySerializationIdentity(repositoryPath), true);
  assert.equal((await resolveIdentity()).ok, true);
  assert.equal(resolverCalls, 2);
});

test('identity refresh preserves an existing authority lane instead of loosening it', async () => {
  const db = new DatabaseSync(':memory:');
  const repositoryPath = 'C:/qubic-fixture';
  try {
    configurePublicationWriterGateRuntime({
      db,
      projects: { qubic: { path: repositoryPath } },
      identityResolver: async ({ repositoryPath: root }) => resolvedIdentity(root),
    });
    await waitForPublicationWriterGateHydration();
    const runtime = publicationWriterGateRuntime();
    const legacy = runtime.store.latestLane(resolvedIdentity(repositoryPath).repositoryIdentity);
    const authority = runtime.store.transitionLaneMode({
      repositoryIdentity: legacy.repositoryIdentity,
      gitCommonDir: legacy.gitCommonDir,
      expectedGeneration: legacy.generation,
      nextMode: LANE_MODES.AUTHORITY,
      authorityGeneration: 1,
      workspaceGeneration: 1,
      createdBy: 'settlement-regression-test',
      reason: 'prove refresh preserves publication authority',
    });
    assert.equal(authority.ok, true);

    const refreshed = await refreshPublicationWriterLaneForConfiguredProject({
      project: 'qubic',
      repositoryPath,
    });
    assert.equal(refreshed.ok, true);
    assert.equal(runtime.store.latestLane(legacy.repositoryIdentity).mode, LANE_MODES.AUTHORITY);

    const legacyWriter = authorizePublicationMutation({
      repositoryPath,
      writerSite: 'queue:setVerdict:shipped',
    });
    assert.equal(legacyWriter.result, WRITER_GATE_RESULTS.PROPOSAL_ONLY);
  } finally {
    db.close();
  }
});

test('the themed-build success path refreshes identity and checks the observable settlement outcome', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const themedBuildStart = server.indexOf('async function executeQubicThemedBuild');
  const themedBuild = server.slice(
    themedBuildStart,
    server.indexOf('async function executeBuildEntry', themedBuildStart),
  );
  const refreshAt = themedBuild.indexOf('await refreshPublicationWriterLaneForConfiguredProject');
  const settleAt = themedBuild.indexOf("const _settlement = queueUpdateStatus(row.id, 'completed')");
  const checkAt = themedBuild.indexOf('_settlement?.applied !== true');
  assert.ok(refreshAt >= 0);
  assert.ok(settleAt > refreshAt);
  assert.ok(checkAt > settleAt);
});
