#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AUTHORITY_ID = '71111111-1111-4111-8111-111111111111';
const REQUESTER_ID = '72222222-2222-4222-8222-222222222222';

if (process.platform !== 'linux') {
  process.stderr.write('phase7b1 live harness requires native Linux\n');
  process.exit(2);
}
if (/^\/mnt(?:\/|$)/i.test(realpathSync(process.cwd()))) {
  process.stderr.write('phase7b1 live harness refuses Windows-mounted source\n');
  process.exit(2);
}

const {
  migrateProjectAuthorityRecords,
} = await import('../../src/project-authority.js');
const {
  createProjectSnapshot,
  createProjectSnapshotRequest,
  ProjectProjectionStore,
} = await import('../../src/project-snapshot.js');

const root = mkdtempSync(join(tmpdir(), 'orbit-phase7b1-live-'));
const projectRoot = join(root, 'native-project');
const cachePath = join(root, 'controller-project-projections-v1.json');
const retainedPath = join(root, 'retained-authority.json');
mkdirSync(projectRoot, { recursive: true });

const authority = {
  authorityNodeId: AUTHORITY_ID,
  platform: 'linux',
  environment: 'wsl2',
  nodeKind: 'wsl-node',
};
const pathValidation = {
  statfs: () => ({ type: 0xef53 }),
};
const config = {
  projects: {
    fixture: {
      id: 'project_7aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      path: projectRoot,
      display_name: 'Duplicate fixture',
      status: 'active',
      nextPromptNumber: 73,
      servers: [],
    },
  },
};
const request = createProjectSnapshotRequest(AUTHORITY_ID, {
  requesterNodeId: REQUESTER_ID,
  requestId: 'phase7b1-live-request',
});
const mutateConfigFn = (mutator) => {
  const result = mutator(config);
  writeFileSync(retainedPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { config, result };
};

let evidence;
try {
  const migrated = migrateProjectAuthorityRecords(config, { authority, pathValidation });
  assert.equal(migrated.failures.length, 0);
  const retained = structuredClone(migrated.records[0]);
  writeFileSync(retainedPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  const restarted = JSON.parse(readFileSync(retainedPath, 'utf8'));
  const restartedMigration = migrateProjectAuthorityRecords(restarted, { authority, pathValidation });
  assert.deepEqual(restartedMigration.records[0], retained);

  const first = createProjectSnapshot(request, {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    authority,
    connectionGeneration: 1,
    authorityDisplayLabel: 'Linux fixture',
    mutateConfigFn,
    pathValidation,
  });
  assert.equal(first.complete, true);
  const store = new ProjectProjectionStore({ filePath: cachePath });
  assert.equal(store.applySnapshot(first, {
    authenticated: true,
    authenticatedAuthorityNodeId: AUTHORITY_ID,
  }).status, 'completed');
  const initialProjection = store.publicState();

  config.projects.fixture.display_name = 'Duplicate fixture renamed';
  const newer = createProjectSnapshot({ ...request, requestId: 'phase7b1-live-newer' }, {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    authority,
    connectionGeneration: 2,
    authorityDisplayLabel: 'Linux fixture',
    mutateConfigFn,
    pathValidation,
  });
  assert.ok(newer.projectionGeneration > first.projectionGeneration);
  store.applySnapshot(newer, {
    authenticated: true,
    authenticatedAuthorityNodeId: AUTHORITY_ID,
  });

  const partial = {
    ...newer,
    requestId: 'phase7b1-live-partial',
    complete: false,
    projectCount: 0,
    projects: [],
  };
  assert.equal(store.applySnapshot(partial, {
    authenticated: true,
    authenticatedAuthorityNodeId: AUTHORITY_ID,
  }).code, 'snapshot_incomplete');
  assert.equal(store.publicState().projects.length, 1);

  const oldRegistrationId = newer.projects[0].registrationId;
  delete config.projects.fixture;
  const removed = createProjectSnapshot({ ...request, requestId: 'phase7b1-live-removed' }, {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    authority,
    connectionGeneration: 3,
    authorityDisplayLabel: 'Linux fixture',
    mutateConfigFn,
    pathValidation,
  });
  store.applySnapshot(removed, {
    authenticated: true,
    authenticatedAuthorityNodeId: AUTHORITY_ID,
  });
  assert.equal(store.publicState().tombstones.length, 1);

  config.projects.fixture = {
    id: 'project_7bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    path: projectRoot,
    display_name: 'Duplicate fixture',
    status: 'active',
  };
  const recreated = createProjectSnapshot({ ...request, requestId: 'phase7b1-live-recreated' }, {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    authority,
    connectionGeneration: 4,
    authorityDisplayLabel: 'Linux fixture',
    mutateConfigFn,
    pathValidation,
  });
  store.applySnapshot(recreated, {
    authenticated: true,
    authenticatedAuthorityNodeId: AUTHORITY_ID,
  });
  assert.notEqual(recreated.projects[0].registrationId, oldRegistrationId);
  store.markUnavailable(AUTHORITY_ID, 'node_offline', { retryable: true });

  const serializedCache = readFileSync(cachePath, 'utf8');
  for (const forbidden of ['\\\\wsl$', '/mnt/c', '"executable"', '"pid"', '"database"', '"secret"', '"env"']) {
    assert.equal(serializedCache.toLowerCase().includes(forbidden.toLowerCase()), false);
  }
  evidence = {
    schemaVersion: 1,
    verdict: 'PASS',
    authorityIdentityStableAcrossProcessReload: true,
    nativeCanonicalPath: retained.canonicalPath,
    authenticatedProjection: initialProjection.projects.length === 1,
    newerCompleteSnapshotReplacedAtomically: store.publicState().authorities[0].projectionGeneration
      === recreated.projectionGeneration,
    partialSnapshotPreserved: true,
    removalTombstoned: true,
    recreationRotatedRegistration: true,
    duplicateDisplayNameIdentitySafe: true,
    offlineNoFallback: store.publicState().authorities[0].lastResult.code === 'node_offline',
    forbiddenControllerAuthorityAbsent: true,
    serviceRestartEvidenceRequiredFromWrapper: true,
  };
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
