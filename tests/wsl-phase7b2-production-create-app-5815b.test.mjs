import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const configDir = join(root, '.tmp', `phase7b2-create-app-${process.pid}`);
const projectsRoot = join(configDir, 'projects');
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_MEMTRACE_PREFLIGHT_DISABLED = 'true';

function fakeProductionDependencies() {
  const completed = async () => ({ data: { ok: true } });
  return {
    queue: {
      assign: () => ({ id: 1, promptNumber: '1' }),
      get: () => ({ id: 1, project: 'fixture', status: 'pending', prompt_number: '1' }),
      output: completed,
      cancel: completed,
      reconcile: completed,
    },
    git: { head: async () => 'a'.repeat(40), read: completed, mutate: completed },
    file: {
      identity: async () => ({ exists: true, digest: 'digest', generation: 1 }),
      read: completed,
      write: completed,
      delete: completed,
    },
    watch: { resnapshot: completed },
    agent: { start: completed, status: completed, cancel: completed },
    pty: { create: completed, input: completed, resize: completed, output: completed, close: completed },
    server: { start: completed, stop: completed, restart: completed, status: completed, logs: completed },
    release: { start: completed, cancel: completed, status: completed, results: completed },
    vault: { status: completed },
    settings: { generation: async () => 1, read: completed, write: completed },
    managedCommand: { generation: async () => 1, read: completed, write: completed },
    releaseCommand: { generation: async () => 1, read: completed, write: completed },
  };
}

test('real createApp startup registers the complete authority executor and readiness source', async () => {
  await mkdir(configDir, { recursive: true });
  await mkdir(projectsRoot, { recursive: true });
  await writeFile(join(configDir, 'config.json'), JSON.stringify({
    projectsRoot,
    projects: {},
    settings: {},
  }));
  const localNodeId = '33333333-3333-4333-8333-333333333333';
  const {
    PROJECT_OPERATION_CAPABILITIES,
    PROJECT_OPERATION_TYPES,
  } = await import('../src/project-operation-types.js');
  const {
    createProjectOperationEnvelopeV1,
  } = await import('../src/project-operation-routing.js');
  const projectId = 'project_11111111-1111-4111-8111-111111111111';
  const registrationId = 'registration_22222222-2222-4222-8222-222222222222';
  const fixtureProject = {
    path: projectsRoot,
    authority: {
      schemaVersion: 1,
      projectId,
      registrationId,
      displayName: 'Fixture',
      slug: 'fixture',
      authorityNodeId: localNodeId,
      canonicalPath: projectsRoot,
      availability: 'available',
      capabilities: [...new Set(Object.values(PROJECT_OPERATION_CAPABILITIES))],
      registrationRevision: 1,
      commandBindingRevision: 1,
    },
  };
  const fixtureConfig = {
    projectsRoot,
    projects: { fixture: fixtureProject },
    settings: {
      codeImpactCheckEnabled: false,
      memtraceEnabled: false,
    },
  };
  await writeFile(join(configDir, 'config.json'), JSON.stringify(fixtureConfig));
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const { createApp } = await import('../src/server.js');
  const app = await createApp(fixtureConfig, {
    projectOperationDependencies: fakeProductionDependencies(),
    projectOperationLocalAuthority: {
      authorityNodeId: localNodeId,
      platform: 'linux',
      environment: 'wsl2',
      nodeKind: 'wsl-node',
    },
  });

  assert.equal(Object.keys(app.locals.projectOperationHandlers).length, 37);
  assert.equal(typeof app.locals.projectOperationExecutor.execute, 'function');
  assert.equal(typeof app.locals.routeProjectOperation, 'function');
  assert.equal(app.locals.projectOperationReadiness().ready, true);
  assert.equal(app.locals.projectOperationReadiness().registered.length, 37);
  assert.equal(typeof app.locals.projectRoutingParticipant.handle, 'function');
  assert.equal(typeof app.locals.validateProjectRouting, 'function');
  assert.equal(typeof app.locals.rerouteProject, 'function');
  assert.equal(typeof app.locals.reconcileProjectRouting, 'function');
  assert.equal(app.locals.projectRoutingReadiness().ready, true);

  const payloads = {
    'queue.create': { content: 'deterministic fixture' },
    'queue.status': { resourceId: 'queue_1' },
    'queue.output': { resourceId: 'queue_1', cursor: 0, limit: 10 },
    'queue.cancel': { resourceId: 'queue_1', expectedGeneration: 1 },
    'queue.reconcile': { resourceId: 'queue_1', cursor: 0, limit: 10 },
    'git.read': { action: 'head' },
    'git.mutate': { action: 'fetch', expectedHead: 'a'.repeat(40) },
    'file.read': { relativePath: 'README.md' },
    'file.write': { relativePath: 'README.md', content: 'fixture', expectedGeneration: 1 },
    'file.delete': { relativePath: 'README.md', expectedGeneration: 1 },
    'watch.subscribe': { relativePath: '' },
    'watch.replay': { resourceId: 'watch_missing', cursor: 0, maxEvents: 10 },
    'watch.resnapshot': { resourceId: 'watch_missing', maxEntries: 10 },
    'agent.start': { agent: 'codex', queueResourceId: 'queue_1' },
    'agent.status': { resourceId: 'agent_fixture' },
    'agent.cancel': { resourceId: 'agent_fixture', expectedGeneration: 1 },
    'pty.create': { agentResourceId: 'agent_fixture', cols: 80, rows: 24 },
    'pty.input': { resourceId: 'pty_fixture', input: 'x', expectedGeneration: 1 },
    'pty.resize': { resourceId: 'pty_fixture', cols: 100, rows: 30, expectedGeneration: 1 },
    'pty.output': { resourceId: 'pty_fixture', cursor: 0, limit: 10 },
    'pty.close': { resourceId: 'pty_fixture', expectedGeneration: 1 },
    'server.start': { serverName: 'fixture', expectedGeneration: 1 },
    'server.stop': { serverName: 'fixture', expectedGeneration: 1 },
    'server.restart': { serverName: 'fixture', expectedGeneration: 1 },
    'server.status': { serverName: 'fixture' },
    'server.logs': { serverName: 'fixture', cursor: 0, limit: 10 },
    'release.start': { targetId: 'fixture', expectedGeneration: 1 },
    'release.cancel': { resourceId: 'release_1', expectedGeneration: 1 },
    'release.status': { resourceId: 'release_1' },
    'release.results': { resourceId: 'release_1', cursor: 0, limit: 10 },
    'vault.status': { requiredReferences: ['fixture/key'] },
    'settings.read': { keys: ['display_name'] },
    'settings.write': { patch: { display_name: 'Fixture' }, expectedGeneration: 1 },
    'managed-command.read': { serverName: 'fixture' },
    'managed-command.write': { serverName: 'fixture', commandRecord: { schemaVersion: 1 }, expectedGeneration: 1 },
    'release-command.read': { role: 'fixture' },
    'release-command.write': { role: 'fixture', commandRecord: { schemaVersion: 1 }, expectedGeneration: 1 },
  };
  for (const [index, operationType] of PROJECT_OPERATION_TYPES.entries()) {
    const envelope = createProjectOperationEnvelopeV1({
      requestId: `request-${index}`,
      idempotencyId: `mutation-${index}`,
      projectId,
      registrationId,
      expectedRegistrationRevision: 1,
      intendedAuthorityNodeId: localNodeId,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload: payloads[operationType],
    });
    const result = await app.locals.projectOperationExecutor.execute(envelope, {
      authenticated: true,
      authenticatedRequesterNodeId: localNodeId,
    });
    assert.notEqual(result.code, 'operation_unsupported', operationType);
  }

  const remoteEnvelope = createProjectOperationEnvelopeV1({
    requestId: 'request-remote-controller',
    idempotencyId: 'mutation-remote-controller',
    projectId,
    registrationId,
    expectedRegistrationRevision: 1,
    intendedAuthorityNodeId: localNodeId,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['queue.status'],
    operationType: 'queue.status',
    payload: { resourceId: 'queue_1' },
  });
  let remoteCalls = 0;
  const remoteResult = await app.locals.routeProjectOperation(remoteEnvelope, {
    projection: {
      projectId,
      registrationId,
      authorityNodeId: localNodeId,
      environment: 'wsl2',
      authoritative: false,
    },
    authorityOnline: true,
    remoteTransport: async () => {
      remoteCalls += 1;
      return { resultVersion: 1, status: 'completed', data: { remote: true } };
    },
    compatibilityExecutor: async () => assert.fail('WSL projections cannot enter local compatibility execution'),
  });
  assert.equal(remoteCalls, 1);
  assert.equal(remoteResult.data.remote, true);
});
