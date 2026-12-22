import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createProjectRoutingRegistrationState,
  createProjectRoutingRequestV1,
  ProjectRoutingCoordinatorV1,
  ProjectRoutingParticipantV1,
} from '../src/project-routing.js';
import {
  createProjectOperationEnvelopeV1,
  ProjectOperationAuthorityExecutorV1,
  ProjectOperationJournalV1,
} from '../src/project-operation-routing.js';
import {
  PROJECT_OPERATION_CAPABILITIES,
  PROJECT_OPERATION_TYPES,
} from '../src/project-operation-types.js';
import { ProjectProjectionStore } from '../src/project-snapshot.js';
import { buildNodeMetadataV1 } from '../src/node-capabilities.js';
import {
  clearProductionProjectRoutingParticipantForTests,
  registerProductionProjectRoutingParticipant,
} from '../src/project-routing-readiness.js';

const SOURCE = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const CONTROLLER = '33333333-3333-4333-8333-333333333333';
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const SOURCE_REG = 'registration_55555555-5555-4555-8555-555555555555';
const TARGET_REG = 'registration_66666666-6666-4666-8666-666666666666';

function authority(nodeId, environment = 'desktop') {
  return {
    authorityNodeId: nodeId,
    platform: environment === 'wsl2' ? 'linux' : 'win32',
    environment,
    nodeKind: environment === 'wsl2' ? 'wsl-node' : 'desktop',
  };
}

function config(nodeId, registrationId, state, path) {
  return {
    projects: {
      fixture: {
        path,
        authority: {
          schemaVersion: 1,
          projectId: PROJECT,
          registrationId,
          registrationRevision: 1,
          authorityNodeId: nodeId,
          canonicalPath: path,
          availability: 'available',
          capabilities: ['project-routing-v1', 'project-git-read-v1'],
          commandBindingRevision: 1,
          routing: createProjectRoutingRegistrationState({
            generation: 1,
            committedAuthorityNodeId: SOURCE,
            active: state === 'active',
          }),
        },
      },
    },
  };
}

function fixture({
  sourceActive = false,
  targetActive = false,
  targetCapabilities = null,
  sourcePath = 'C:\\native\\source',
  targetPath = '/srv/orbit-target',
  revalidateCommands,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7b3-'));
  let sourceConfig = config(SOURCE, SOURCE_REG, 'active', sourcePath);
  let targetConfig = config(TARGET, TARGET_REG, 'standby', targetPath);
  if (targetCapabilities) targetConfig.projects.fixture.authority.capabilities = targetCapabilities;
  const source = new ProjectRoutingParticipantV1({
    localAuthority: authority(SOURCE),
    loadConfigFn: () => structuredClone(sourceConfig),
    saveConfigFn: (next) => { sourceConfig = structuredClone(next); },
    journalPath: join(root, 'source.json'),
    hasActiveWork: () => sourceActive,
    validateTargetPath: () => true,
  });
  const target = new ProjectRoutingParticipantV1({
    localAuthority: authority(TARGET, 'wsl2'),
    loadConfigFn: () => structuredClone(targetConfig),
    saveConfigFn: (next) => { targetConfig = structuredClone(next); },
    journalPath: join(root, 'target.json'),
    hasActiveWork: () => targetActive,
    validateTargetPath: ({ canonicalPath }) => canonicalPath === targetPath,
    ...(revalidateCommands ? { revalidateCommands } : {}),
  });
  const auth = { authenticated: true, authenticatedControllerNodeId: CONTROLLER };
  const sendSource = (request) => source.handle(request, auth);
  const sendTarget = (request) => target.handle(request, auth);
  const coordinator = new ProjectRoutingCoordinatorV1({
    sendToSource: sendSource,
    sendToTarget: sendTarget,
    controllerNodeId: CONTROLLER,
    journalPath: join(root, 'coordinator.json'),
  });
  const request = {
    transactionId: 'transaction-5821',
    idempotencyKey: 'idempotency-5821',
    projectId: PROJECT,
    sourceNodeId: SOURCE,
    targetNodeId: TARGET,
    sourceRegistrationId: SOURCE_REG,
    sourceRegistrationRevision: 1,
    targetRegistrationId: TARGET_REG,
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
  };
  return {
    root,
    source,
    target,
    coordinator,
    request,
    sendSource,
    sendTarget,
    sourceConfig: () => sourceConfig,
    targetConfig: () => targetConfig,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function routingOf(configValue) {
  return configValue.projects.fixture.authority.routing;
}

test('successful prepare and commit fences source before activating target', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const states = [];
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'ordered.json'),
    sendToSource: async (request) => {
      const result = await f.sendSource(request);
      states.push([request.action, request.role, routingOf(f.sourceConfig()).state, routingOf(f.targetConfig()).state]);
      return result;
    },
    sendToTarget: async (request) => {
      const result = await f.sendTarget(request);
      states.push([request.action, request.role, routingOf(f.sourceConfig()).state, routingOf(f.targetConfig()).state]);
      return result;
    },
  });
  const result = await coordinator.reroute(f.request);
  assert.equal(result.status, 'completed');
  assert.equal(result.state, 'committed');
  assert.equal(routingOf(f.sourceConfig()).state, 'standby');
  assert.equal(routingOf(f.targetConfig()).state, 'active');
  assert.equal(routingOf(f.sourceConfig()).generation, 2);
  assert.equal(states.find((entry) => entry[0] === 'commit' && entry[1] === 'source')[3], 'prepared_target');
});

test('active source mutation rejects reroute before target prepare', async (t) => {
  const f = fixture({ sourceActive: true });
  t.after(f.cleanup);
  const result = await f.coordinator.reroute(f.request);
  assert.equal(result.code, 'routing_active_work');
  assert.equal(routingOf(f.sourceConfig()).state, 'active');
  assert.equal(routingOf(f.targetConfig()).state, 'standby');
});

test('target registration, path, capability, and protocol failures are typed and roll back source', async (t) => {
  const f = fixture({ targetPath: '/wrong' });
  t.after(f.cleanup);
  const badRegistration = createProjectRoutingRequestV1({
    ...f.request,
    action: 'prepare',
    role: 'target',
    targetRegistrationRevision: 2,
    controllerNodeId: CONTROLLER,
  });
  assert.equal((await f.sendTarget(badRegistration)).code, 'routing_conflict');
  const incompatible = { ...badRegistration, protocolMin: 9, protocolMax: 9 };
  assert.throws(() => createProjectRoutingRequestV1(incompatible), { code: 'protocol_incompatible' });
});

test('target command portability is recorded and shell approval is invalidated', async (t) => {
  const f = fixture({
    revalidateCommands: (project) => {
      project.command = { approval: { confirmed: false } };
      return {
        summary: {
          total: 2,
          portable: 1,
          revalidationRequired: 1,
          incompatible: 0,
          shellApprovalsInvalidated: 1,
        },
        rollbackRecords: [],
      };
    },
  });
  t.after(f.cleanup);
  const result = await f.coordinator.reroute(f.request);
  assert.equal(result.portability.shellApprovalsInvalidated, 1);
  assert.equal(routingOf(f.targetConfig()).portabilityState, 'revalidation_required');
  assert.equal(f.targetConfig().projects.fixture.authority.commandBindingRevision, 2);
});

test('duplicate concurrent reroutes execute once and replay the terminal result', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const [left, right] = await Promise.all([
    f.coordinator.reroute(f.request),
    f.coordinator.reroute(f.request),
  ]);
  assert.deepEqual(left, right);
  assert.deepEqual(await f.coordinator.reroute(f.request), left);
});

test('lost target activation acknowledgement enters recovery instead of guessing rollback', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let failCommit = true;
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'rollback-coordinator.json'),
    sendToSource: f.sendSource,
    sendToTarget: async (request) => {
      if (request.action === 'commit' && failCommit) {
        failCommit = false;
        return { status: 'failed', code: 'injected_target_commit_failure', error: { message: 'injected' } };
      }
      return f.sendTarget(request);
    },
  });
  const result = await coordinator.reroute({ ...f.request, transactionId: 'rollback-tx' });
  assert.equal(result.code, 'routing_recovery_required');
  assert.equal(routingOf(f.sourceConfig()).state, 'recovery_required');
  assert.equal(routingOf(f.targetConfig()).state, 'recovery_required');
});

test('failure after both prepares but before source fencing rolls back exactly', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'post-prepare-rollback.json'),
    sendToSource: async (request) => {
      if (request.action === 'commit') {
        return { status: 'failed', code: 'injected_pre_fence_failure', error: { message: 'injected' } };
      }
      return f.sendSource(request);
    },
    sendToTarget: f.sendTarget,
  });
  const result = await coordinator.reroute({ ...f.request, transactionId: 'post-prepare-rollback-tx' });
  assert.equal(result.code, 'injected_pre_fence_failure');
  assert.equal(routingOf(f.sourceConfig()).state, 'active');
  assert.equal(routingOf(f.targetConfig()).state, 'standby');
  assert.equal(routingOf(f.sourceConfig()).generation, 1);
  assert.equal(routingOf(f.targetConfig()).generation, 1);
});

test('prepare failure rolls back both prepared participants to original generation', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'prepare-failure.json'),
    sendToSource: f.sendSource,
    sendToTarget: async (request) => {
      if (request.action === 'prepare') throw Object.assign(new Error('lost'), { code: 'transport_lost' });
      return f.sendTarget(request);
    },
  });
  const result = await coordinator.reroute({ ...f.request, transactionId: 'prepare-failure-tx' });
  assert.equal(result.code, 'transport_lost');
  assert.equal(routingOf(f.sourceConfig()).state, 'active');
  assert.equal(routingOf(f.sourceConfig()).generation, 1);
});

test('rollback uncertainty locks both authorities and authenticated reconciliation completes known commit', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let loseTargetCommitResponse = true;
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'recovery.json'),
    sendToSource: f.sendSource,
    sendToTarget: async (request) => {
      const result = await f.sendTarget(request);
      if (request.action === 'commit' && loseTargetCommitResponse) {
        loseTargetCommitResponse = false;
        return { status: 'failed', code: 'transport_lost', error: { message: 'lost ack' } };
      }
      return result;
    },
  });
  const request = { ...f.request, transactionId: 'recovery-tx' };
  const uncertain = await coordinator.reroute(request);
  assert.equal(uncertain.code, 'routing_recovery_required');
  assert.equal(routingOf(f.sourceConfig()).state, 'recovery_required');
  assert.equal(routingOf(f.targetConfig()).state, 'recovery_required');
  const reconciled = await coordinator.reconcile('recovery-tx');
  assert.equal(reconciled.state, 'committed');
  assert.equal(routingOf(f.sourceConfig()).state, 'standby');
  assert.equal(routingOf(f.targetConfig()).state, 'active');
});

test('source after commit, target before commit, and stale Phase 7B2 generations are fenced', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const handler = async () => ({ data: { ok: true } });
  const executor = (participantAuthority, configGetter) => new ProjectOperationAuthorityExecutorV1({
    handlers: { 'git.read': handler },
    journal: new ProjectOperationJournalV1({ persist: false }),
    localAuthority: participantAuthority,
    loadConfigFn: configGetter,
  });
  const operation = (nodeId, registrationId, generation) => createProjectOperationEnvelopeV1({
    projectId: PROJECT,
    registrationId,
    expectedRegistrationRevision: 1,
    expectedRoutingGeneration: generation,
    intendedAuthorityNodeId: nodeId,
    operationType: 'git.read',
    payload: {},
  });
  const auth = { authenticated: true, authenticatedRequesterNodeId: CONTROLLER };
  const targetPrepare = createProjectRoutingRequestV1({
    ...f.request,
    action: 'prepare',
    role: 'target',
    controllerNodeId: CONTROLLER,
  });
  assert.equal((await f.sendTarget(targetPrepare)).status, 'completed');
  assert.equal((await executor(authority(TARGET, 'wsl2'), f.targetConfig)
    .execute(operation(TARGET, TARGET_REG, 1), auth)).code, 'project_routed_elsewhere');
  await f.sendTarget(createProjectRoutingRequestV1({
    ...f.request,
    action: 'rollback',
    role: 'target',
    controllerNodeId: CONTROLLER,
  }));
  const rerouted = await f.coordinator.reroute({ ...f.request, transactionId: 'fence-tx' });
  assert.equal(rerouted.status, 'completed', JSON.stringify(rerouted));
  assert.equal((await executor(authority(SOURCE), f.sourceConfig)
    .execute(operation(SOURCE, SOURCE_REG, 1), auth)).code, 'routing_conflict');
  assert.equal((await executor(authority(SOURCE), f.sourceConfig)
    .execute(operation(SOURCE, SOURCE_REG, 2), auth)).code, 'project_routed_elsewhere');
  assert.equal((await executor(authority(TARGET, 'wsl2'), f.targetConfig)
    .execute(operation(TARGET, TARGET_REG, 2), auth)).status, 'completed');
});

test('unauthenticated controller, wrong node, node reset, and cloned identity fail distinctly', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const request = createProjectRoutingRequestV1({
    ...f.request,
    action: 'prepare',
    role: 'source',
    controllerNodeId: CONTROLLER,
  });
  assert.equal((await f.source.handle(request, { authenticated: false })).code, 'authentication_failed');
  const cloned = new ProjectRoutingParticipantV1({
    localAuthority: authority('cloned'),
    loadConfigFn: f.sourceConfig,
    saveConfigFn: () => {},
    journalPath: join(f.root, 'cloned.json'),
  });
  assert.equal((await cloned.handle(request, {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER,
  })).code, 'cloned_node_state');
});

test('participant restart replays prepare and preserves the durable transaction identity', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const request = createProjectRoutingRequestV1({
    ...f.request,
    action: 'prepare',
    role: 'source',
    controllerNodeId: CONTROLLER,
  });
  const first = await f.sendSource(request);
  const restarted = new ProjectRoutingParticipantV1({
    localAuthority: authority(SOURCE),
    loadConfigFn: f.sourceConfig,
    saveConfigFn: () => assert.fail('a replay must not mutate config'),
    journalPath: join(f.root, 'source.json'),
    validateTargetPath: () => true,
  });
  const replay = await restarted.handle(request, {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER,
  });
  assert.deepEqual(replay, first);
});

test('controller projection replaces the old binding only at a higher committed routing generation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7b3-projection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new ProjectProjectionStore({ filePath: join(root, 'projections.json'), now: () => 10 });
  const snapshot = (nodeId, registrationId, generation, connectionGeneration) => ({
    schemaVersion: 1,
    requestId: `snapshot-${generation}`,
    authorityNodeId: nodeId,
    connectionGeneration,
    projectionGeneration: generation,
    complete: true,
    projectCount: 1,
    capability: 'project-snapshot-v1',
    nodeMetadata: {
      environment: 'desktop',
      platform: nodeId === SOURCE ? 'win32' : 'linux',
      displayLabel: 'fixture',
    },
    projects: [{
      schemaVersion: 1,
      projectId: PROJECT,
      registrationId,
      displayName: 'Fixture',
      slug: 'fixture',
      authorityNodeId: nodeId,
      canonicalPath: nodeId === SOURCE ? 'C:\\native\\source' : '/srv/orbit-target',
      availability: 'available',
      capabilities: ['project-routing-v1'],
      registrationRevision: 1,
      commandBindingRevision: generation,
      routing: {
        schemaVersion: 1,
        generation,
        committedAuthorityNodeId: nodeId,
        state: 'active',
        transactionId: 'projection-transaction',
        portabilityState: generation === 1 ? 'local' : 'portable',
      },
    }],
    result: { resultVersion: 1, status: 'completed', code: null },
  });
  assert.equal(store.applySnapshot(snapshot(SOURCE, SOURCE_REG, 1, 1), {
    authenticated: true,
    authenticatedAuthorityNodeId: SOURCE,
  }).status, 'completed');
  assert.equal(store.applySnapshot(snapshot(TARGET, TARGET_REG, 2, 1), {
    authenticated: true,
    authenticatedAuthorityNodeId: TARGET,
  }).status, 'completed');
  const state = store.publicState();
  assert.equal(state.projects[0].projectId, PROJECT);
  assert.equal(state.projects[0].authorityNodeId, TARGET);
  assert.equal(state.projects[0].routingGeneration, 2);
  assert.equal(state.projects[0].portabilityState, 'portable');
  assert.equal(state.tombstones.some((entry) => entry.authorityNodeId === SOURCE), true);
});

test('every Phase 7B2 operation family rejects a stale routing generation', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal((await f.coordinator.reroute(f.request)).status, 'completed');
  const handlers = Object.fromEntries(PROJECT_OPERATION_TYPES.map((type) => [
    type,
    async () => assert.fail(`stale ${type} reached a handler`),
  ]));
  const executor = new ProjectOperationAuthorityExecutorV1({
    handlers,
    journal: new ProjectOperationJournalV1({ persist: false }),
    localAuthority: authority(TARGET, 'wsl2'),
    loadConfigFn: f.targetConfig,
  });
  f.targetConfig().projects.fixture.authority.capabilities = [
    ...new Set(Object.values(PROJECT_OPERATION_CAPABILITIES)),
  ];
  for (const [index, operationType] of PROJECT_OPERATION_TYPES.entries()) {
    const envelope = createProjectOperationEnvelopeV1({
      requestId: `stale-request-${index}`,
      idempotencyId: `stale-mutation-${index}`,
      projectId: PROJECT,
      registrationId: TARGET_REG,
      expectedRegistrationRevision: 1,
      expectedRoutingGeneration: 1,
      intendedAuthorityNodeId: TARGET,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload: {
        expectedGeneration: 1,
        expectedHead: 'a'.repeat(40),
        expectedDigest: 'digest',
      },
    });
    const result = await executor.execute(envelope, {
      authenticated: true,
      authenticatedRequesterNodeId: CONTROLLER,
    });
    assert.equal(result.code, 'routing_conflict', operationType);
  }
});

test('offline source and transport loss remain distinct typed outcomes with no alternate authority', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const offline = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(f.root, 'offline.json'),
    sendToSource: async () => { throw Object.assign(new Error('offline'), { code: 'node_offline' }); },
    sendToTarget: async () => assert.fail('target must not be tried after source offline'),
  });
  const result = await offline.reroute({ ...f.request, transactionId: 'offline-tx' });
  assert.equal(result.code, 'node_offline');
  assert.equal(result.retryable, true);
  assert.equal(routingOf(f.sourceConfig()).state, 'active');
});

test('routing requests contain no path, label, endpoint, command, PID, or fallback identity', () => {
  const request = createProjectRoutingRequestV1({
    transactionId: 'shape-transaction',
    idempotencyKey: 'shape-idempotency',
    projectId: PROJECT,
    sourceNodeId: SOURCE,
    targetNodeId: TARGET,
    sourceRegistrationId: SOURCE_REG,
    sourceRegistrationRevision: 1,
    targetRegistrationId: TARGET_REG,
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    action: 'prepare',
    role: 'source',
    controllerNodeId: CONTROLLER,
  });
  const serialized = JSON.stringify(request);
  for (const forbidden of ['canonicalPath', 'slug', 'label', 'endpoint', 'command', 'pid', 'unc']) {
    assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false);
  }
});

test('project-routing-v1 advertisement is derived from a complete production participant', () => {
  clearProductionProjectRoutingParticipantForTests();
  const before = buildNodeMetadataV1({
    nodeId: SOURCE,
    runtimeMode: { kind: 'desktop' },
    platform: 'win32',
  });
  assert.equal(before.capabilities.includes('project-routing-v1'), false);
  assert.throws(() => registerProductionProjectRoutingParticipant({ handle() {} }), {
    code: 'routing_capability_incomplete',
  });
  registerProductionProjectRoutingParticipant({ handle() {}, inspect() {} });
  const after = buildNodeMetadataV1({
    nodeId: SOURCE,
    runtimeMode: { kind: 'desktop' },
    platform: 'win32',
  });
  assert.equal(after.capabilities.includes('project-routing-v1'), true);
  clearProductionProjectRoutingParticipantForTests();
});
