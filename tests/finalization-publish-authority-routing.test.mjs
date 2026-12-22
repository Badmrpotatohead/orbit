// Phase 3 cutover wiring (single-publication-authority-stabilization-spec-v2):
// makes the live finalization publish call site lane-mode-aware. Legacy mode
// must stay byte-identical; authority mode must route through
// src/product-publication-authority.js (requestedWriter: 'authority') and
// fail closed on failure without ever falling back to the legacy writer; a
// missing/unregistered lane row must still default to legacy (the q10999
// lane-window class).

import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import {
  configurePublicationWriterGateRuntime,
  LANE_MODES,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

const COMMIT = 'a'.repeat(40);

function repositoryIdentityFor(seed) {
  return `git-common-dir:${seed.repeat(64).slice(0, 64)}`;
}

function stubIdentityResolver(repositoryIdentity, gitCommonDir) {
  return () => ({
    ok: true,
    status: 'resolved',
    repositoryIdentity,
    gitCommonDir,
    comparisonKey: gitCommonDir.toLowerCase(),
  });
}

function harness({ publishCommit } = {}) {
  const calls = [];
  const persisted = [];
  const logs = [];
  return {
    calls,
    persisted,
    logs,
    publishCommit: publishCommit || (async options => {
      calls.push(options);
      return {
        state: 'SHIPPED',
        push: { attempted: true, exitCode: 0, category: null, remote: 'origin', branch: 'master' },
      };
    }),
    persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    log: message => logs.push(message),
  };
}

afterEach(() => {
  resetPublicationWriterGateRuntimeForTests();
});

test('authority-mode lane routes publication through product-publication-authority.js and never calls the legacy writer', async () => {
  const db = new DatabaseSync(':memory:');
  const REPOSITORY = repositoryIdentityFor('1');
  const GIT_COMMON_DIR = 'C:/repo-authority/.git';
  // A non-empty `projects` map is required for the writer-gate runtime to be
  // `enabled` (see configurePublicationWriterGateRuntime); this also
  // auto-provisions the durable lane at generation 1 in LEGACY mode.
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: 'C:/repo-authority' } },
    identityResolver: stubIdentityResolver(REPOSITORY, GIT_COMMON_DIR),
  });
  const runtime = publicationWriterGateRuntime();
  const legacyLane = runtime.store.latestLane(REPOSITORY);
  assert.equal(legacyLane.mode, LANE_MODES.LEGACY);
  const cutover = runtime.store.transitionLaneMode({
    repositoryIdentity: REPOSITORY,
    gitCommonDir: GIT_COMMON_DIR,
    expectedGeneration: legacyLane.generation,
    nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration: 9,
    workspaceGeneration: 2,
    createdBy: 'test-authority-cutover',
  });
  assert.equal(cutover.ok, true);

  const authorityCalls = [];
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 90001,
    slug: 'fixture',
    attributedCommit: COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo-authority',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    authorityWorkspaceEligible: true,
    shadowRow: { prompt_number: 4242, owner_session_id: 'owner-1' },
    authorityPublish: async request => {
      authorityCalls.push(request);
      return { ok: true, leaseId: 'test-lease-id' };
    },
    ...h,
  });

  assert.equal(h.calls.length, 0, 'the legacy publishCommit writer must never be invoked for an authority-mode lane');
  assert.equal(authorityCalls.length, 1);
  assert.equal(authorityCalls[0].repositoryIdentity, REPOSITORY);
  assert.equal(authorityCalls[0].project, 'fixture');
  assert.equal(authorityCalls[0].queueRowId, 90001);
  assert.equal(authorityCalls[0].sourceCommit, COMMIT);
  assert.equal(authorityCalls[0].targetRemote, 'origin');
  assert.equal(authorityCalls[0].targetRef, 'refs/heads/master');

  const permits = runtime.store.snapshot().permits;
  const authorityPermit = permits.find(permit => permit.writerSite === 'finalization-publish:executePublication'
    && permit.result === WRITER_GATE_RESULTS.AUTHORITY_PERMIT);
  assert.ok(authorityPermit, 'the writer gate must have issued requestedWriter=authority a real AUTHORITY_PERMIT');

  assert.equal(result.published, true);
  assert.equal(result.decision, 'attempted');
  db.close();
});

test('legacy-mode lane is byte-identical: legacy writer is invoked exactly as before and product-publication-authority is never reached', async () => {
  const db = new DatabaseSync(':memory:');
  const REPOSITORY = repositoryIdentityFor('2');
  const GIT_COMMON_DIR = 'C:/repo-legacy/.git';
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: 'C:/repo-legacy' } },
    identityResolver: stubIdentityResolver(REPOSITORY, GIT_COMMON_DIR),
  });
  const runtime = publicationWriterGateRuntime();
  assert.equal(runtime.store.latestLane(REPOSITORY).mode, LANE_MODES.LEGACY);

  const authorityCalls = [];
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 90002,
    slug: 'fixture',
    attributedCommit: COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo-legacy',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    authorityPublish: async request => { authorityCalls.push(request); return { ok: true }; },
    ...h,
  });

  assert.equal(h.calls.length, 1, 'the legacy writer must still be invoked exactly once for a legacy-mode lane');
  assert.deepEqual(h.calls[0].commitResult, { commitHash: COMMIT });
  assert.equal(authorityCalls.length, 0, 'product-publication-authority must never be reached for a legacy-mode lane');
  assert.equal(result.published, true);
  assert.equal(result.decision, 'attempted');

  const permits = runtime.store.snapshot().permits;
  assert.ok(permits.every(permit => permit.result !== WRITER_GATE_RESULTS.AUTHORITY_PERMIT));
  db.close();
});

test('authority-mode publication failure fails closed with an honest, attributable reason and never touches the legacy writer', async () => {
  const db = new DatabaseSync(':memory:');
  const REPOSITORY = repositoryIdentityFor('3');
  const GIT_COMMON_DIR = 'C:/repo-authority-fail/.git';
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: 'C:/repo-authority-fail' } },
    identityResolver: stubIdentityResolver(REPOSITORY, GIT_COMMON_DIR),
  });
  const runtime = publicationWriterGateRuntime();
  const legacyLane = runtime.store.latestLane(REPOSITORY);
  const cutover = runtime.store.transitionLaneMode({
    repositoryIdentity: REPOSITORY,
    gitCommonDir: GIT_COMMON_DIR,
    expectedGeneration: legacyLane.generation,
    nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration: 4,
    workspaceGeneration: 1,
    createdBy: 'test-authority-failure',
  });
  assert.equal(cutover.ok, true);

  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 90003,
    slug: 'fixture',
    attributedCommit: COMMIT,
    commitOrigin: 'agent',
    worktreePath: 'C:/repo-authority-fail',
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    authorityWorkspaceEligible: true,
    shadowRow: { prompt_number: 5150, owner_session_id: 'owner-3' },
    // No authorityPublish override: exercise the REAL default implementation,
    // which is not yet wired to actually push (Phase 4 is frozen) and must
    // therefore fail closed with an honest, attributable reason.
    ...h,
  });

  assert.equal(h.calls.length, 0, 'the legacy writer must never be touched on an authority-mode failure');
  assert.equal(result.published, false);
  assert.equal(result.decision, 'failed');
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.category, 'product-publication-authority-failed-closed');
  assert.match(h.persisted[0].push.reason, /product-publication-authority/);
  assert.match(h.persisted[0].push.reason, /failed closed/);
  db.close();
});

test('a missing/unregistered lane row (q10999 lane-window class) defaults to legacy publication', async () => {
  const db = new DatabaseSync(':memory:');
  const repo = 'C:/repo-lane-window';
  const REPOSITORY = repositoryIdentityFor('4');
  const GIT_COMMON_DIR = 'C:/repo-lane-window/.git';
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: repo } },
    identityResolver: stubIdentityResolver(REPOSITORY, GIT_COMMON_DIR),
  });
  db.exec(`
    DROP TRIGGER trg_publication_writer_lane_modes_append_only_delete;
    DELETE FROM publication_writer_lane_modes;
  `);
  const runtime = publicationWriterGateRuntime();
  assert.equal(runtime.store.snapshot().lanes.length, 0, 'the fixture must start with no durable lane row');

  const authorityCalls = [];
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 90004,
    slug: 'fixture',
    attributedCommit: COMMIT,
    commitOrigin: 'agent',
    worktreePath: repo,
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    authorityPublish: async request => { authorityCalls.push(request); return { ok: true }; },
    ...h,
  });

  assert.equal(h.calls.length, 1, 'a project with no lane row yet must still publish through the legacy writer');
  assert.equal(authorityCalls.length, 0);
  assert.equal(result.published, true);
  const lanes = runtime.store.snapshot().lanes;
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].mode, LANE_MODES.LEGACY);
  assert.equal(lanes[0].createdBy, 'configured-project-gate-fallback');
  db.close();
});
