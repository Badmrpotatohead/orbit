import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  canonicalizeAuthorityProjectPath,
  ensureProjectAuthorityRecord,
  isStableNodeId,
  migrateProjectAuthorityRecords,
} from '../src/project-authority.js';
import {
  buildNodeMetadataV1,
  LOCAL_NODE_CAPABILITIES,
  supportsProjectSnapshotCapability,
} from '../src/node-capabilities.js';
import { normalizeNodeRoster } from '../src/node-roster.js';
import {
  createProjectSnapshot,
  createProjectSnapshotRequest,
  operationResult,
  PROJECT_PROJECTION_TOMBSTONE_MS,
  ProjectProjectionStore,
  validateProjectSnapshotRequest,
} from '../src/project-snapshot.js';

const AUTHORITY_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER_ID = '22222222-2222-4222-8222-222222222222';
const REPLACEMENT_ID = '33333333-3333-4333-8333-333333333333';

function fixture() {
  return mkdtempSync(join(tmpdir(), 'orbit-phase7b1-'));
}

function authority(root, overrides = {}) {
  return {
    authorityNodeId: AUTHORITY_ID,
    platform: process.platform,
    environment: 'desktop',
    nodeKind: 'desktop',
    ...overrides,
  };
}

function project(root, overrides = {}) {
  return {
    id: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    path: root,
    display_name: 'Fixture',
    status: 'active',
    servers: [{ name: 'keep-me', command: 'legacy-compatibility-only' }],
    nextPromptNumber: 91,
    ...overrides,
  };
}

function mutationFor(config) {
  return (mutator) => ({ result: mutator(config), config });
}

function request(target = AUTHORITY_ID) {
  return createProjectSnapshotRequest(target, {
    requesterNodeId: REQUESTER_ID,
    requestId: 'request-5813',
  });
}

function snapshotProject(root, overrides = {}) {
  return {
    schemaVersion: 1,
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Fixture',
    slug: 'fixture',
    authorityNodeId: AUTHORITY_ID,
    canonicalPath: '/home/orbit/fixture',
    availability: 'available',
    capabilities: ['project-snapshot-v1'],
    registrationRevision: 1,
    gitIdentity: null,
    commandBindingRevision: 1,
    ...overrides,
  };
}

function completeSnapshot(root, overrides = {}) {
  const projects = overrides.projects || [snapshotProject(root)];
  return {
    schemaVersion: 1,
    requestId: 'request-5813',
    authorityNodeId: AUTHORITY_ID,
    connectionGeneration: 1,
    projectionGeneration: 1,
    complete: true,
    projectCount: projects.length,
    projects,
    protocol: { min: 1, max: 1, negotiated: 1 },
    capability: 'project-snapshot-v1',
    nodeMetadata: {
      nodeId: AUTHORITY_ID,
      displayLabel: 'Linux helper',
      platform: 'linux',
      environment: 'wsl2',
      distroMetadataId: 'wsl:fixture-distro',
      capabilities: ['project-snapshot-v1'],
    },
    result: operationResult({ requestId: 'request-5813', authorityNodeId: AUTHORITY_ID }),
    ...overrides,
    projects,
    projectCount: projects.length,
  };
}

test('legacy registration migration is additive and retains every existing field', () => {
  const root = fixture();
  try {
    const original = project(root);
    const config = { projects: { fixture: structuredClone(original) } };
    const first = migrateProjectAuthorityRecords(config, { authority: authority(root) });
    assert.equal(first.failures.length, 0);
    assert.equal(first.records.length, 1);
    assert.equal(config.projects.fixture.path, original.path);
    assert.deepEqual(config.projects.fixture.servers, original.servers);
    assert.equal(config.projects.fixture.nextPromptNumber, 91);
    assert.match(first.records[0].projectId, /^project_[0-9a-f-]{36}$/i);
    assert.match(first.records[0].registrationId, /^registration_[0-9a-f-]{36}$/i);
    const retained = structuredClone(first.records[0]);
    const second = migrateProjectAuthorityRecords(config, { authority: authority(root) });
    assert.equal(second.changed, false);
    assert.deepEqual(second.records[0], retained);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('display edits retain opaque identities while path changes create a new registration generation', () => {
  const root = fixture();
  const nextRoot = fixture();
  try {
    const config = { projects: { fixture: project(root) } };
    const first = migrateProjectAuthorityRecords(config, { authority: authority(root) }).records[0];
    config.projects.fixture.display_name = 'Renamed';
    const renamed = migrateProjectAuthorityRecords(config, { authority: authority(root) }).records[0];
    assert.equal(renamed.projectId, first.projectId);
    assert.equal(renamed.registrationId, first.registrationId);
    assert.equal(renamed.registrationRevision, first.registrationRevision + 1);
    config.projects.fixture.path = nextRoot;
    const moved = migrateProjectAuthorityRecords(config, { authority: authority(nextRoot) }).records[0];
    assert.equal(moved.projectId, first.projectId);
    assert.notEqual(moved.registrationId, first.registrationId);
    assert.equal(moved.registrationRevision, renamed.registrationRevision + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(nextRoot, { recursive: true, force: true });
  }
});

test('failed WSL migration leaves the legacy project record usable and unchanged', () => {
  const config = { projects: { fixture: project('/mnt/c/project') } };
  const before = structuredClone(config);
  const migrated = migrateProjectAuthorityRecords(config, {
    authority: authority('/mnt/c/project', {
      platform: 'linux',
      environment: 'wsl2',
      nodeKind: 'wsl-node',
    }),
    pathValidation: {
      realpath: (value) => value,
      lstat: () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      statfs: () => ({ type: 0x01021997 }),
    },
  });
  assert.equal(migrated.failures[0].code, 'unsafe_native_path');
  assert.deepEqual(config, before);
});

test('native WSL path policy rejects mounts, UNC, traversal, aliases, symlinks, and 9p', () => {
  const adapters = {
    platform: 'linux',
    environment: 'wsl2',
    realpath: (value) => value,
    lstat: () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
    statfs: () => ({ type: 0xef53 }),
  };
  assert.equal(canonicalizeAuthorityProjectPath('/home/orbit/project', adapters), '/home/orbit/project');
  for (const unsafe of ['/mnt/c/project', '//server/share', '/home/orbit/../escape', 'C:\\project']) {
    assert.throws(() => canonicalizeAuthorityProjectPath(unsafe, adapters), { code: 'unsafe_native_path' });
  }
  assert.throws(() => canonicalizeAuthorityProjectPath('/home/orbit/link', {
    ...adapters,
    realpath: () => '/outside/project',
  }), { code: 'unsafe_native_path' });
  assert.throws(() => canonicalizeAuthorityProjectPath('/home/orbit/project', {
    ...adapters,
    statfs: () => ({ type: 0x01021997 }),
  }), { code: 'unsafe_native_path' });
});

test('Windows and Mac local path behavior remains native and compatible', () => {
  const directory = 'C:\\Users\\orbit\\project';
  assert.equal(canonicalizeAuthorityProjectPath(directory, {
    platform: 'win32',
    environment: 'desktop',
    realpath: (value) => value,
    lstat: () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
  }), directory);
  const mac = '/Users/orbit/project';
  assert.equal(canonicalizeAuthorityProjectPath(mac, {
    platform: 'darwin',
    environment: 'desktop',
    realpath: (value) => value,
    lstat: () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
  }), mac);
  assert.equal(ensureProjectAuthorityRecord(project(mac), {
    slug: 'fixture',
    authority: { authorityNodeId: null, platform: 'darwin', environment: 'desktop' },
  }).compatibleLocalOnly, true);
});

test('node metadata reports stable identity, protocol, platform, distro state, and capabilities', () => {
  const metadata = buildNodeMetadataV1({
    runtimeMode: { kind: 'wsl-node', nodeId: AUTHORITY_ID },
    nodeId: AUTHORITY_ID,
    platform: 'linux',
    architecture: 'x64',
    connectionGeneration: 7,
    displayLabel: 'Duplicate label is presentation only',
  });
  assert.equal(metadata.nodeId, AUTHORITY_ID);
  assert.equal(metadata.environment, 'wsl2');
  assert.equal(metadata.connectionGeneration, 7);
  assert.equal(metadata.protocolMin, 1);
  assert.equal(metadata.protocolMax, 1);
  assert.ok(LOCAL_NODE_CAPABILITIES.includes('project-snapshot-v1'));
  assert.equal(supportsProjectSnapshotCapability(metadata), true);
  assert.equal(isStableNodeId(metadata.nodeId), true);
});

test('WSL roster identity never falls back to hostname or label and duplicate IDs are cloned state', () => {
  const invalid = normalizeNodeRoster([{
    environment: 'wsl2',
    nodeName: 'spoofed-host',
    label: 'spoofed-label',
  }])[0];
  assert.equal(invalid.node_id, null);
  assert.equal(invalid.operationResult.code, 'cloned_node_state');

  const duplicates = normalizeNodeRoster([
    { node_id: AUTHORITY_ID, node_label: 'Same', environment: 'wsl2' },
    { node_id: AUTHORITY_ID, node_label: 'Same', environment: 'wsl2' },
  ]);
  assert.equal(duplicates[0].compatibilityState, 'cloned');
  assert.equal(duplicates[1].operationResult.code, 'cloned_node_state');

  const oldMac = normalizeNodeRoster([{ nodeName: 'legacy-mac', platform: 'darwin' }])[0];
  assert.equal(oldMac.node_id, 'legacy-mac');
});

test('snapshot request authentication, authority, capability, and protocol fail closed', () => {
  const valid = request();
  assert.equal(validateProjectSnapshotRequest(valid, {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    localAuthorityNodeId: AUTHORITY_ID,
  }).negotiatedProtocol, 1);
  const cases = [
    [{ ...valid }, { authenticated: false }, 'authentication_failed'],
    [{ ...valid, requesterNodeId: REPLACEMENT_ID }, { authenticated: true }, 'authentication_failed'],
    [{ ...valid, intendedAuthorityNodeId: REPLACEMENT_ID }, { authenticated: true }, 'project_routed_elsewhere'],
    [{ ...valid, requiredCapability: 'other-v1' }, { authenticated: true }, 'capability_unsupported'],
    [{ ...valid, protocolMin: 2, protocolMax: 2 }, { authenticated: true }, 'protocol_incompatible'],
  ];
  for (const [candidate, options, code] of cases) {
    assert.throws(() => validateProjectSnapshotRequest(candidate, {
      authenticatedRequesterNodeId: REQUESTER_ID,
      localAuthorityNodeId: AUTHORITY_ID,
      ...options,
    }), { code });
  }
});

test('authenticated complete snapshot is consistent, bounded, idempotent, and path-input free', () => {
  const root = fixture();
  try {
    const config = { projects: { fixture: project(root) } };
    const options = {
      authenticated: true,
      authenticatedRequesterNodeId: REQUESTER_ID,
      authority: authority(root),
      connectionGeneration: 4,
      mutateConfigFn: mutationFor(config),
    };
    const first = createProjectSnapshot(request(), options);
    const second = createProjectSnapshot(request(), options);
    assert.equal(first.complete, true);
    assert.equal(first.projectCount, 1);
    assert.equal(first.result.status, 'completed');
    assert.equal(second.projectionGeneration, first.projectionGeneration);
    assert.deepEqual(second.projects, first.projects);
    assert.equal(first.projects[0].canonicalPath, root);
    const injected = createProjectSnapshot({ ...request(), projectPath: '/outside' }, options);
    assert.equal(injected.complete, false);
    assert.equal(injected.result.code, 'protocol_incompatible');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('complete snapshots atomically replace projections and preserve duplicate names and slugs by opaque ID', () => {
  const root = fixture();
  try {
    const cache = join(root, 'projection.json');
    const store = new ProjectProjectionStore({ filePath: cache });
    const duplicate = snapshotProject(root, {
      projectId: 'project_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      registrationId: 'registration_dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    const result = store.applySnapshot(completeSnapshot(root, {
      projects: [snapshotProject(root), duplicate],
    }), {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    assert.equal(result.status, 'completed');
    const state = store.publicState();
    assert.equal(state.authoritative, false);
    assert.equal(state.projects.length, 2);
    assert.equal(new Set(state.projects.map((entry) => entry.projectId)).size, 2);
    assert.equal(state.projects.every((entry) => entry.path === undefined), true);
    assert.equal(state.projects.every((entry) => entry.pathDisplay === '/home/orbit/fixture'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('partial, failed, stale, replayed, and wrong-authority snapshots cannot erase or replace projections', () => {
  const root = fixture();
  try {
    const store = new ProjectProjectionStore({ filePath: join(root, 'projection.json') });
    const first = completeSnapshot(root);
    assert.equal(store.applySnapshot(first, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    }).status, 'completed');
    const before = store.publicState().projects;

    const partial = { ...first, complete: false, projects: [], projectCount: 0 };
    assert.equal(store.applySnapshot(partial, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    }).code, 'snapshot_incomplete');
    assert.deepEqual(store.publicState().projects, before);

    const stale = { ...first, connectionGeneration: 0, projectionGeneration: 0 };
    assert.equal(store.applySnapshot(stale, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    }).code, 'projection_generation_conflict');
    assert.deepEqual(store.publicState().projects, before);

    assert.equal(store.applySnapshot(first, {
      authenticated: true,
      authenticatedAuthorityNodeId: REPLACEMENT_ID,
    }).code, 'authentication_failed');
    assert.deepEqual(store.publicState().projects, before);

    assert.equal(store.applySnapshot(first, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    }).status, 'completed');
    assert.equal(store.publicState().projects.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing registrations become bounded tombstones and recreation cannot inherit registration identity', () => {
  const root = fixture();
  let now = 1_000;
  try {
    const store = new ProjectProjectionStore({
      filePath: join(root, 'projection.json'),
      now: () => now,
    });
    const first = completeSnapshot(root);
    store.applySnapshot(first, { authenticated: true, authenticatedAuthorityNodeId: AUTHORITY_ID });
    const removed = completeSnapshot(root, {
      projectionGeneration: 2,
      projects: [],
    });
    store.applySnapshot(removed, { authenticated: true, authenticatedAuthorityNodeId: AUTHORITY_ID });
    assert.equal(store.publicState().projects.length, 0);
    assert.equal(store.publicState().tombstones[0].availability, 'unregistered');
    const recreated = completeSnapshot(root, {
      projectionGeneration: 3,
      projects: [snapshotProject(root, {
        registrationId: 'registration_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        registrationRevision: 2,
      })],
    });
    store.applySnapshot(recreated, { authenticated: true, authenticatedAuthorityNodeId: AUTHORITY_ID });
    assert.equal(store.publicState().tombstones.length, 0);
    assert.notEqual(
      store.publicState().projects[0].registrationId,
      first.projects[0].registrationId,
    );

    store.applySnapshot({ ...removed, projectionGeneration: 4 }, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    now += PROJECT_PROJECTION_TOMBSTONE_MS + 1;
    store.applySnapshot({ ...removed, projectionGeneration: 5 }, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    assert.equal(store.publicState().tombstones.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('node reset marks old projections replaced without rebinding them', () => {
  const root = fixture();
  try {
    const store = new ProjectProjectionStore({ filePath: join(root, 'projection.json') });
    store.applySnapshot(completeSnapshot(root), {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    assert.equal(store.markNodeReplaced(AUTHORITY_ID, REPLACEMENT_ID), true);
    const state = store.publicState();
    assert.equal(state.authorities[0].compatibility, 'node_replaced');
    assert.equal(state.projects[0].authorityNodeId, AUTHORITY_ID);
    assert.equal(state.projects[0].availability, 'node_replaced');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an authenticated new node identity for the same distro marks the prior authority replaced', () => {
  const root = fixture();
  try {
    const store = new ProjectProjectionStore({ filePath: join(root, 'projection.json') });
    store.applySnapshot(completeSnapshot(root), {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    const replacement = completeSnapshot(root, {
      authorityNodeId: REPLACEMENT_ID,
      requestId: 'replacement-snapshot',
      projects: [snapshotProject(root, {
        projectId: 'project_ffffffff-ffff-4fff-8fff-ffffffffffff',
        registrationId: 'registration_ffffffff-ffff-4fff-8fff-ffffffffffff',
        authorityNodeId: REPLACEMENT_ID,
      })],
      result: operationResult({
        requestId: 'replacement-snapshot',
        authorityNodeId: REPLACEMENT_ID,
      }),
    });
    assert.equal(store.applySnapshot(replacement, {
      authenticated: true,
      authenticatedAuthorityNodeId: REPLACEMENT_ID,
    }).status, 'completed');
    const oldAuthority = store.publicState().authorities.find((entry) => entry.authorityNodeId === AUTHORITY_ID);
    assert.equal(oldAuthority.compatibility, 'node_replaced');
    assert.equal(oldAuthority.replacementNodeId, REPLACEMENT_ID);
    assert.equal(store.publicState().projects.some((entry) => (
      entry.authorityNodeId === AUTHORITY_ID && entry.availability === 'node_replaced'
    )), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('offline authorities become stale without Windows or alternate-node fallback', () => {
  const root = fixture();
  try {
    const cache = join(root, 'projection.json');
    const store = new ProjectProjectionStore({ filePath: cache });
    store.applySnapshot(completeSnapshot(root), {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    store.markUnavailable(AUTHORITY_ID, 'node_offline', { retryable: true });
    const state = store.publicState();
    assert.equal(state.authorities[0].freshness, 'stale');
    assert.equal(state.authorities[0].lastResult.code, 'node_offline');
    assert.equal(state.projects.length, 1);
    assert.equal(JSON.stringify(state).includes('fallback'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection rejects executable authority, secrets, PIDs, database handles, and oversized snapshots', () => {
  const root = fixture();
  try {
    const store = new ProjectProjectionStore({ filePath: join(root, 'projection.json') });
    for (const injected of [
      { command: 'npm run dev' },
      { executable: '/usr/bin/npm' },
      { env: { TOKEN: 'secret' } },
      { pid: 123 },
      { database: 'queue.db' },
    ]) {
      const response = completeSnapshot(root, {
        projects: [snapshotProject(root, injected)],
      });
      assert.equal(store.applySnapshot(response, {
        authenticated: true,
        authenticatedAuthorityNodeId: AUTHORITY_ID,
      }).code, 'snapshot_incomplete');
    }
    const oversized = completeSnapshot(root, {
      projects: Array.from({ length: 501 }, (_, index) => snapshotProject(root, {
        projectId: `project_${String(index).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
      })),
    });
    assert.equal(store.applySnapshot(oversized, {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    }).code, 'snapshot_incomplete');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection cache is separate from authority config and contains only disposable state', () => {
  const root = fixture();
  try {
    const configPath = join(root, 'config.json');
    const cachePath = join(root, 'projection.json');
    writeFileSync(configPath, JSON.stringify({ projects: { fixture: project(root) } }));
    const store = new ProjectProjectionStore({ filePath: cachePath });
    store.applySnapshot(completeSnapshot(root), {
      authenticated: true,
      authenticatedAuthorityNodeId: AUTHORITY_ID,
    });
    assert.notEqual(configPath, cachePath);
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    assert.equal(cache.records[Object.keys(cache.records)[0]].canonicalPath, undefined);
    assert.equal(cache.records[Object.keys(cache.records)[0]].executable, undefined);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).projects.fixture.path, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 7B1 production additions do not introduce operation routing', () => {
  const authoritySource = readFileSync(new URL('../src/project-authority.js', import.meta.url), 'utf8');
  const snapshotSource = readFileSync(new URL('../src/project-snapshot.js', import.meta.url), 'utf8');
  const combined = `${authoritySource}\n${snapshotSource}`;
  for (const forbiddenImport of [
    './queue.js',
    './git.js',
    './servers.js',
    './modules/build-runner.js',
    './editor',
  ]) {
    assert.equal(combined.includes(forbiddenImport), false);
  }
  assert.equal(combined.includes('shell: true'), false);
  assert.equal(combined.includes('spawn('), false);
  assert.equal(combined.includes('exec('), false);
});

test('registration, relay, roster, API, and Electron readers expose the versioned Phase 7B1 boundary', () => {
  const registration = readFileSync(new URL('../src/project-registration.js', import.meta.url), 'utf8');
  const relay = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const electron = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(registration, /ensureProjectAuthorityRecord/);
  assert.match(registration, /preferredRegistrationId:\s*registrationId/);
  assert.match(relay, /project:snapshot:request/);
  assert.match(relay, /project:snapshot:response/);
  assert.match(relay, /buildNodeMetadataV1/);
  assert.match(relay, /connectionGeneration/);
  assert.match(server, /\/api\/project-projections/);
  assert.match(server, /authoritative:\s*false/);
  assert.match(server, /requestProjectSnapshot/);
  assert.match(electron, /connection_generation/);
  assert.match(electron, /compatibility_state/);
  assert.doesNotMatch(server.slice(
    server.indexOf("app.get('/api/project-projections'"),
    server.indexOf('// ── Cross-Node Project Import'),
  ), /enqueue|spawnClaude|startServer|startReleaseBuild|open-file/);
});

test('stable Phase 7 snapshot/projection errors remain distinct', () => {
  const codes = [
    'node_offline',
    'endpoint_discovery_failed',
    'authentication_failed',
    'protocol_incompatible',
    'capability_unsupported',
    'project_unregistered',
    'project_routed_elsewhere',
    'project_unavailable',
    'unsafe_native_path',
    'stale_projection',
    'node_replaced',
    'cloned_node_state',
    'snapshot_incomplete',
    'projection_generation_conflict',
  ];
  for (const code of codes) {
    const result = operationResult({ status: 'failed', code, message: 'bounded' });
    assert.equal(result.code, code);
    assert.equal(result.error.code, code);
    assert.notEqual(result.code, 'unknown');
  }
});
