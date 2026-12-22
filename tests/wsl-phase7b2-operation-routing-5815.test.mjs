import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createProjectOperationEnvelopeV1,
  ProjectOperationAuthorityExecutorV1,
  ProjectOperationJournalV1,
  resolveProjectOperationAuthority,
  routeProjectOperationV1,
  validateProjectOperationEnvelopeV1,
} from '../src/project-operation-routing.js';
import {
  PROJECT_OPERATION_CAPABILITIES,
  PROJECT_OPERATION_TYPES,
} from '../src/project-operation-types.js';

const AUTHORITY_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER_ID = '22222222-2222-4222-8222-222222222222';
const WRONG_NODE_ID = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REGISTRATION_ID = 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ALL_CAPABILITIES = [...new Set(Object.values(PROJECT_OPERATION_CAPABILITIES))];

function fixture() {
  return mkdtempSync(join(tmpdir(), 'orbit-phase7b2-'));
}

function project(overrides = {}) {
  return {
    path: '/home/orbit/fixture',
    display_name: 'Fixture',
    authority: {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      registrationId: REGISTRATION_ID,
      displayName: 'Fixture',
      slug: 'fixture',
      authorityNodeId: AUTHORITY_ID,
      canonicalPath: '/home/orbit/fixture',
      availability: 'available',
      capabilities: ALL_CAPABILITIES,
      registrationRevision: 7,
      commandBindingRevision: 3,
      ...overrides.authority,
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'authority')),
  };
}

function config(overrides = {}) {
  return { projects: { fixture: project(overrides) } };
}

function payloadFor(type) {
  if (type === 'git.mutate') return { action: 'checkout', expectedHead: 'abc123', target: 'feature' };
  if (type === 'file.write') return { relativePath: 'src/a.js', expectedDigest: 'sha256:old', content: 'next' };
  if (type === 'file.delete') return { relativePath: 'src/a.js', expectedDigest: 'sha256:old' };
  if (['pty.input', 'pty.resize', 'pty.close'].includes(type)) {
    return { resourceId: 'pty_1', expectedGeneration: 1, ...(type === 'pty.input' ? { input: 'x' } : {}) };
  }
  if (['server.start', 'server.stop', 'server.restart'].includes(type)) {
    return { serverName: 'web', expectedGeneration: 1 };
  }
  if (type === 'release.start') return { targetId: 'linux', expectedGeneration: 1 };
  if (type === 'release.cancel') return { resourceId: 'build_1', expectedGeneration: 1 };
  if (type === 'settings.write') return { expectedGeneration: 1, patch: { color: 'blue' } };
  if (type === 'managed-command.write') {
    return {
      expectedGeneration: 1,
      serverName: 'web',
      commandRecord: {
        managedServerRecordVersion: 1,
        commandSpec: { mode: 'exec', executable: 'npm', args: ['run', 'dev'] },
      },
    };
  }
  if (type === 'release-command.write') {
    return {
      expectedGeneration: 1,
      role: { scope: 'target', targetId: 'linux', name: 'build' },
      commandRecord: {
        commandSpec: { mode: 'exec', executable: 'npm', args: ['run', 'build'] },
      },
    };
  }
  if (type === 'file.read') return { relativePath: 'src/a.js', maxBytes: 4096 };
  if (type === 'watch.replay') return { resourceId: 'watch_1', cursor: 4, maxEvents: 100 };
  if (type === 'queue.create') return { content: '[Orbit] PROMPT #5815 fixture', model: 'test' };
  if (type.endsWith('.cancel') || type.endsWith('.close')) return { resourceId: `${type}_1` };
  return { resourceId: `${type}_1`, cursor: 0, limit: 50 };
}

function envelope(type = 'git.read', overrides = {}) {
  return createProjectOperationEnvelopeV1({
    requestId: overrides.requestId || `request-${type.replace('.', '-')}`,
    idempotencyId: overrides.idempotencyId || `idempotency-${type.replace('.', '-')}`,
    projectId: overrides.projectId || PROJECT_ID,
    registrationId: overrides.registrationId || REGISTRATION_ID,
    expectedRegistrationRevision: overrides.expectedRegistrationRevision ?? 7,
    intendedAuthorityNodeId: overrides.intendedAuthorityNodeId || AUTHORITY_ID,
    requiredCapability: overrides.requiredCapability || PROJECT_OPERATION_CAPABILITIES[type],
    operationType: type,
    payload: overrides.payload || payloadFor(type),
    protocolMin: overrides.protocolMin ?? 1,
    protocolMax: overrides.protocolMax ?? 1,
    capabilityVersion: overrides.capabilityVersion ?? 1,
  });
}

function auth(overrides = {}) {
  return {
    authenticated: true,
    authenticatedRequesterNodeId: REQUESTER_ID,
    localAuthority: {
      authorityNodeId: AUTHORITY_ID,
      platform: 'linux',
      environment: 'wsl2',
      nodeKind: 'wsl-node',
    },
    loadConfigFn: () => config(),
    ...overrides,
  };
}

function executor(handlers, overrides = {}) {
  return new ProjectOperationAuthorityExecutorV1({
    handlers,
    journal: new ProjectOperationJournalV1({ persist: false }),
    loadConfigFn: () => config(),
    localAuthority: auth().localAuthority,
    ...overrides,
  });
}

test('valid local authority resolution returns only the authority-local registration and path', () => {
  const resolved = resolveProjectOperationAuthority(envelope('git.read'), auth());
  assert.equal(resolved.projectId, PROJECT_ID);
  assert.equal(resolved.registrationId, REGISTRATION_ID);
  assert.equal(resolved.authorityNodeId, AUTHORITY_ID);
  assert.equal(resolved.canonicalPath, '/home/orbit/fixture');
});

test('wrong node, project, registration, and registration revision fail with distinct typed errors', () => {
  const cases = [
    [envelope('git.read', { intendedAuthorityNodeId: WRONG_NODE_ID }), 'project_routed_elsewhere'],
    [envelope('git.read', { projectId: 'project_cccccccc-cccc-4ccc-8ccc-cccccccccccc' }), 'project_unregistered'],
    [envelope('git.read', { registrationId: 'registration_cccccccc-cccc-4ccc-8ccc-cccccccccccc' }), 'routing_conflict'],
    [envelope('git.read', { expectedRegistrationRevision: 6 }), 'routing_conflict'],
  ];
  for (const [candidate, code] of cases) {
    assert.throws(() => resolveProjectOperationAuthority(candidate, auth()), { code });
  }
});

test('sender authentication, capability, protocol, and capability versions fail closed', () => {
  assert.throws(() => resolveProjectOperationAuthority(envelope(), auth({ authenticated: false })), {
    code: 'authentication_failed',
  });
  assert.throws(() => resolveProjectOperationAuthority(envelope(), auth({
    loadConfigFn: () => config({ authority: { capabilities: [] } }),
  })), { code: 'capability_unsupported' });
  assert.throws(() => validateProjectOperationEnvelopeV1({
    ...envelope(),
    protocolMin: 2,
    protocolMax: 2,
  }), { code: 'protocol_incompatible' });
  assert.throws(() => validateProjectOperationEnvelopeV1({
    ...envelope(),
    capabilityVersion: 2,
  }), { code: 'protocol_incompatible' });
});

test('duplicate mutation delivery executes once and concurrent duplicates join the same launch', async () => {
  let launches = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const target = executor({
    'queue.create': async () => {
      launches += 1;
      await gate;
      return { resource: { type: 'queue', id: 'queue_91', promptNumber: 91 }, data: { queueRowId: 4 } };
    },
  });
  const request = envelope('queue.create');
  const first = target.execute(request, auth());
  const duplicate = target.execute(request, auth());
  release();
  const [left, right] = await Promise.all([first, duplicate]);
  assert.equal(launches, 1);
  assert.deepEqual(left, right);
  assert.equal(left.resource.promptNumber, 91);
});

test('read requests replay by request ID and reject request-ID reuse for changed content', async () => {
  let reads = 0;
  const target = executor({
    'git.read': async () => ({ data: { head: `head-${++reads}` } }),
  });
  const request = envelope('git.read');
  const first = await target.execute(request, auth());
  const replay = await target.execute(request, auth());
  assert.deepEqual(replay, first);
  assert.equal(reads, 1);
  const conflict = await target.execute(envelope('git.read', {
    requestId: request.requestId,
    idempotencyId: 'another-idempotency',
    payload: { resourceId: 'different' },
  }), auth());
  assert.equal(conflict.code, 'idempotency_conflict');
});

test('authentication and the local registration are re-resolved before every replay', async () => {
  let resolutions = 0;
  const target = executor({
    'git.read': async () => ({ data: { head: 'abc123' } }),
  }, {
    loadConfigFn: () => {
      resolutions += 1;
      return config();
    },
  });
  const request = envelope('git.read');
  assert.equal((await target.execute(request, auth())).status, 'completed');
  assert.equal((await target.execute(request, auth())).status, 'completed');
  assert.equal(resolutions, 2);
  const unauthorized = await target.execute(request, auth({ authenticated: false }));
  assert.equal(unauthorized.code, 'authentication_failed');
  assert.equal(unauthorized.data, null);
});

test('durable journal returns existing authority resource after executor recreation', async () => {
  const root = fixture();
  try {
    const journalPath = join(root, 'journal.json');
    let launches = 0;
    const request = envelope('agent.start');
    const firstExecutor = executor({
      'agent.start': async () => ({ resource: { type: 'agent', id: `agent_${++launches}` }, outputCursor: 3 }),
    }, { journal: new ProjectOperationJournalV1({ filePath: journalPath }) });
    const first = await firstExecutor.execute(request, auth());
    const restarted = executor({
      'agent.start': async () => ({ resource: { type: 'agent', id: `agent_${++launches}` }, outputCursor: 99 }),
    }, { journal: new ProjectOperationJournalV1({ filePath: journalPath }) });
    const reconciled = await restarted.execute(request, auth());
    assert.equal(launches, 1);
    assert.deepEqual(reconciled, first);
    assert.equal(reconciled.outputCursor, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('offline controller route is typed and never invokes local, compatibility, UNC, or alternate fallback', async () => {
  let localCalls = 0;
  let compatibilityCalls = 0;
  const request = envelope('file.read');
  const result = await routeProjectOperationV1(request, {
    projection: {
      authoritative: false,
      environment: 'wsl2',
      projectId: PROJECT_ID,
      registrationId: REGISTRATION_ID,
      authorityNodeId: AUTHORITY_ID,
    },
    authorityOnline: false,
    localExecutor: { execute: async () => { localCalls += 1; } },
    compatibilityExecutor: async () => { compatibilityCalls += 1; },
  });
  assert.equal(result.status, 'offline');
  assert.equal(result.code, 'node_offline');
  assert.equal(localCalls, 0);
  assert.equal(compatibilityCalls, 0);
  assert.doesNotMatch(JSON.stringify(result), /\\\\|unc|fallback/i);
});

test('routing recovery controller projection fails closed before transport or compatibility fallback', async () => {
  let remoteCalls = 0;
  let compatibilityCalls = 0;
  const result = await routeProjectOperationV1(envelope('managed-command.read'), {
    projection: {
      authoritative: false,
      environment: 'wsl2',
      projectId: PROJECT_ID,
      registrationId: REGISTRATION_ID,
      authorityNodeId: AUTHORITY_ID,
      routingState: 'recovery_required',
    },
    authorityOnline: true,
    remoteTransport: async () => { remoteCalls += 1; },
    compatibilityExecutor: async () => { compatibilityCalls += 1; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'routing_recovery_required');
  assert.equal(result.reconcileRequired, true);
  assert.equal(remoteCalls, 0);
  assert.equal(compatibilityCalls, 0);
});

test('remote controller projection addresses transport but cannot authorize or execute', async () => {
  let remoteCalls = 0;
  const request = envelope('queue.status');
  const result = await routeProjectOperationV1(request, {
    projection: {
      authoritative: false,
      environment: 'wsl2',
      projectId: PROJECT_ID,
      registrationId: REGISTRATION_ID,
      authorityNodeId: AUTHORITY_ID,
    },
    authorityOnline: true,
    remoteTransport: async (sent) => {
      remoteCalls += 1;
      assert.equal(sent, request);
      return { resultVersion: 1, status: 'completed', authorityNodeId: AUTHORITY_ID };
    },
    localExecutor: { execute: async () => assert.fail('controller projection executed locally') },
  });
  assert.equal(remoteCalls, 1);
  assert.equal(result.authorityNodeId, AUTHORITY_ID);
});

test('queue identity and durable row are allocated only by the authority handler', async () => {
  const controllerProjection = { requestId: 'projection-only', status: 'requested' };
  const target = executor({
    'queue.create': async ({ authority }) => ({
      resource: { type: 'queue', id: 'authority-row-17', promptNumber: 5815 },
      data: { owner: authority.authorityNodeId },
    }),
  });
  const result = await target.execute(envelope('queue.create'), auth());
  assert.equal(result.resource.promptNumber, 5815);
  assert.equal(result.resource.id, 'authority-row-17');
  assert.deepEqual(controllerProjection, { requestId: 'projection-only', status: 'requested' });
});

test('Git, file, and settings mutations require generation checks and preserve typed conflicts', async () => {
  const target = executor({
    'git.mutate': async () => ({ status: 'failed', code: 'git_revision_conflict', message: 'HEAD changed' }),
    'file.write': async () => ({ status: 'failed', code: 'file_revision_conflict', message: 'digest changed' }),
    'settings.write': async () => ({ status: 'failed', code: 'generation_conflict', message: 'settings changed' }),
  });
  assert.equal((await target.execute(envelope('git.mutate'), auth())).code, 'git_revision_conflict');
  assert.equal((await target.execute(envelope('file.write'), auth())).code, 'file_revision_conflict');
  assert.equal((await target.execute(envelope('settings.write'), auth())).code, 'generation_conflict');
  assert.throws(() => createProjectOperationEnvelopeV1({
    ...envelope('git.mutate'),
    requestId: 'missing-head',
    idempotencyId: 'missing-head',
    payload: { action: 'checkout' },
  }), { code: 'git_revision_conflict' });
});

test('watcher cursor gaps are typed and resnapshot stays authority-owned', async () => {
  const target = executor({
    'watch.replay': async () => ({
      status: 'interrupted',
      code: 'watch_interrupted',
      message: 'cursor gap',
      resource: { type: 'watch', id: 'watch_1' },
      outputCursor: 19,
      data: { gap: { requested: 4, oldestAvailable: 12 }, resnapshotRequired: true },
    }),
    'watch.resnapshot': async () => ({ outputCursor: 20, data: { entries: ['src'] } }),
  });
  const gap = await target.execute(envelope('watch.replay'), auth());
  assert.equal(gap.code, 'watch_interrupted');
  assert.equal(gap.data.resnapshotRequired, true);
  assert.equal((await target.execute(envelope('watch.resnapshot'), auth())).outputCursor, 20);
});

test('agent and PTY resources retain authority ownership through cancellation and close', async () => {
  const calls = [];
  const handlers = Object.fromEntries(['agent.start', 'agent.cancel', 'pty.create', 'pty.close'].map((type) => [
    type,
    async ({ payload, authority }) => {
      calls.push([type, payload.resourceId || null, authority.authorityNodeId]);
      return { resource: { type: type.split('.')[0], id: payload.resourceId || `${type}-owned`, generation: 1 } };
    },
  ]));
  const target = executor(handlers);
  await target.execute(envelope('agent.start'), auth());
  await target.execute(envelope('agent.cancel'), auth());
  await target.execute(envelope('pty.create'), auth());
  await target.execute(envelope('pty.close'), auth());
  assert.equal(calls.every((entry) => entry[2] === AUTHORITY_ID), true);
});

test('managed-server lifecycle invokes typed local handlers without raw commands', async () => {
  const seen = [];
  const handlers = Object.fromEntries(['server.start', 'server.stop', 'server.restart', 'server.status', 'server.logs'].map((type) => [
    type,
    async ({ payload }) => {
      seen.push(payload);
      return { resource: { type: 'server', id: 'web', generation: 2 }, data: { state: 'running' } };
    },
  ]));
  const target = executor(handlers);
  for (const type of Object.keys(handlers)) {
    const result = await target.execute(envelope(type), auth());
    assert.equal(result.resource.type, 'server');
  }
  assert.equal(seen.some((value) => 'command' in value || 'commandSpec' in value), false);
});

test('release Dispatch rejects command-bearing payloads and routes typed lifecycle requests', async () => {
  assert.throws(() => createProjectOperationEnvelopeV1({
    ...envelope('release.start'),
    requestId: 'dispatch-command',
    idempotencyId: 'dispatch-command',
    payload: { targetId: 'linux', expectedGeneration: 1, command: 'npm run build' },
  }), { code: 'protocol_incompatible' });
  const target = executor(Object.fromEntries(
    ['release.start', 'release.cancel', 'release.status', 'release.results'].map((type) => [
      type,
      async () => ({ resource: { type: 'build', id: 'build_1', generation: 1 } }),
    ]),
  ));
  for (const type of ['release.start', 'release.cancel', 'release.status', 'release.results']) {
    assert.equal((await target.execute(envelope(type), auth())).resource.id, 'build_1');
  }
});

test('vault status crosses no secret, key value, path, process, or database authority', async () => {
  const target = executor({
    'vault.status': async () => ({ data: { state: 'credentials_locked', requiredReferences: ['github'] } }),
  });
  const result = await target.execute(envelope('vault.status'), auth());
  assert.equal(result.data.state, 'credentials_locked');
  assert.doesNotMatch(JSON.stringify(result), /secretValue|password|canonicalPath|processId|dbPath/);
});

test('structured managed and release command writes are generation checked', async () => {
  const seen = [];
  const target = executor({
    'managed-command.write': async ({ payload }) => {
      seen.push(payload.commandRecord.commandSpec);
      return { data: { generation: 2, state: 'migrated_exec_active' } };
    },
    'release-command.write': async ({ payload }) => {
      seen.push(payload.commandRecord.commandSpec);
      return { data: { generation: 2, state: 'migrated_exec_active' } };
    },
  });
  await target.execute(envelope('managed-command.write'), auth());
  await target.execute(envelope('release-command.write'), auth());
  assert.deepEqual(seen.map((entry) => entry.mode), ['exec', 'exec']);
  assert.equal(seen.every((entry) => Array.isArray(entry.args)), true);
});

test('Windows and Mac local projects retain explicit compatibility execution', async () => {
  const seen = [];
  for (const platform of ['win32', 'darwin']) {
    const result = await routeProjectOperationV1(envelope('git.read'), {
      projection: { authoritative: true, platform, environment: 'desktop' },
      localAuthorityNodeId: WRONG_NODE_ID,
      compatibilityExecutor: async (request) => {
        seen.push([platform, request.operationType]);
        return { resultVersion: 1, status: 'completed', data: { compatibility: platform } };
      },
    });
    assert.equal(result.data.compatibility, platform);
  }
  assert.deepEqual(seen, [['win32', 'git.read'], ['darwin', 'git.read']]);
});

test('every Phase 7A operation family is versioned, capability-bound, and executable only after resolution', async () => {
  const invoked = [];
  const handlers = Object.fromEntries(PROJECT_OPERATION_TYPES.map((type) => [
    type,
    async ({ authority }) => {
      invoked.push([type, authority.projectId, authority.authorityNodeId]);
      return { data: { family: type.split('.')[0] } };
    },
  ]));
  const target = executor(handlers);
  for (const type of PROJECT_OPERATION_TYPES) {
    const result = await target.execute(envelope(type), auth());
    assert.equal(result.status, 'completed', `${type}: ${result.code}`);
  }
  assert.equal(invoked.length, PROJECT_OPERATION_TYPES.length);
  assert.equal(invoked.every(([, projectId, nodeId]) => projectId === PROJECT_ID && nodeId === AUTHORITY_ID), true);
});

test('requests contain opaque identities and reject executable roots, UNC, traversal, PIDs, databases, and secrets', () => {
  const request = envelope('file.read');
  assert.equal(Object.hasOwn(request, 'path'), false);
  assert.equal(Object.hasOwn(request, 'slug'), false);
  for (const payload of [
    { projectPath: '/home/orbit/fixture' },
    { canonicalPath: '/home/orbit/fixture' },
    { relativePath: '..\\outside' },
    { relativePath: '//server/share' },
    { pid: 42 },
    { dbPath: 'queue.db' },
    { secretValue: 'nope' },
  ]) {
    assert.throws(() => createProjectOperationEnvelopeV1({
      ...request,
      requestId: `bad-${Object.keys(payload)[0]}`,
      idempotencyId: `bad-${Object.keys(payload)[0]}`,
      payload,
    }));
  }
});
