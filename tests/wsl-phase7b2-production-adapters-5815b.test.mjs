import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNodeMetadataV1 } from '../src/node-capabilities.js';
import { createProductionProjectOperationHandlers } from '../src/project-operation-adapters.js';
import {
  clearProductionProjectOperationHandlersForTests,
  getProductionProjectOperationReadiness,
  registerProductionProjectOperationHandlers,
} from '../src/project-operation-readiness.js';
import {
  createProjectOperationEnvelopeV1,
  ProjectOperationAuthorityExecutorV1,
  ProjectOperationJournalV1,
} from '../src/project-operation-routing.js';
import {
  PROJECT_OPERATION_AUTHORITY_CAPABILITIES,
  PROJECT_OPERATION_CAPABILITIES,
  PROJECT_OPERATION_TYPES,
} from '../src/project-operation-types.js';

const authority = Object.freeze({
  projectId: 'project_11111111-1111-4111-8111-111111111111',
  registrationId: 'registration_22222222-2222-4222-8222-222222222222',
  registrationRevision: 7,
  authorityNodeId: '33333333-3333-4333-8333-333333333333',
  slug: 'authority-only',
  canonicalPath: '/srv/orbit/authority-only',
  project: Object.freeze({ path: '/srv/orbit/authority-only' }),
});

function completeImplementations(calls) {
  const families = {};
  for (const operationType of PROJECT_OPERATION_TYPES) {
    const [family, action] = operationType.split('.');
    families[family] ||= {};
    families[family][action] = async (input) => {
      calls.push({ operationType, input });
      return { data: { operationType } };
    };
  }
  return families;
}

test('production registry installs one adapter for every one of the 37 operation types', async () => {
  const calls = [];
  const handlers = createProductionProjectOperationHandlers(completeImplementations(calls));
  assert.equal(PROJECT_OPERATION_TYPES.length, 37);
  assert.deepEqual(Object.keys(handlers).sort(), [...PROJECT_OPERATION_TYPES].sort());

  for (const operationType of PROJECT_OPERATION_TYPES) {
    const envelope = {
      requestId: `request-${operationType}`,
      idempotencyId: `mutation-${operationType}`,
      operationType,
    };
    const result = await handlers[operationType]({ envelope, payload: {}, authority });
    assert.equal(result.data.operationType, operationType);
  }
  assert.equal(calls.length, 37);
});

test('every adapter receives only the resolver-supplied authority path and opaque identities', async () => {
  const calls = [];
  const handlers = createProductionProjectOperationHandlers(completeImplementations(calls));
  await handlers['file.read']({
    envelope: { requestId: 'request-authority', idempotencyId: 'mutation-authority' },
    payload: { relativePath: 'src/index.js' },
    authority,
  });
  assert.equal(calls[0].input.authority.canonicalPath, authority.canonicalPath);
  assert.equal(calls[0].input.authority.slug, authority.slug);
  assert.equal(calls[0].input.authority.projectId, authority.projectId);
  assert.equal(calls[0].input.authority.registrationId, authority.registrationId);
  assert.equal(calls[0].input.payload.relativePath, 'src/index.js');
});

test('unknown payload authority fields are rejected before a production implementation runs', async () => {
  const calls = [];
  const handlers = createProductionProjectOperationHandlers(completeImplementations(calls));
  await assert.rejects(
    handlers['file.read']({
      envelope: { requestId: 'request-path', idempotencyId: 'mutation-path' },
      payload: { relativePath: 'README.md', canonicalPath: 'C:\\controller\\clone' },
      authority,
    }),
    (error) => error?.code === 'protocol_incompatible',
  );
  assert.equal(calls.length, 0);
});

test('capability advertisement remains fail closed until the complete production set registers', () => {
  clearProductionProjectOperationHandlersForTests();
  const unavailable = buildNodeMetadataV1({
    nodeId: '44444444-4444-4444-8444-444444444444',
    platform: 'linux',
    arch: 'x64',
    runtimeMode: { kind: 'desktop' },
  });
  for (const capability of PROJECT_OPERATION_AUTHORITY_CAPABILITIES) {
    assert.equal(unavailable.capabilities.includes(capability), false);
  }

  const calls = [];
  const complete = createProductionProjectOperationHandlers(completeImplementations(calls));
  const incomplete = { ...complete };
  delete incomplete['release.results'];
  assert.throws(
    () => registerProductionProjectOperationHandlers(incomplete),
    (error) => error?.code === 'project_operation_handlers_incomplete'
      && error?.missing?.includes('release.results'),
  );
  assert.equal(getProductionProjectOperationReadiness().ready, false);

  registerProductionProjectOperationHandlers(complete);
  const available = buildNodeMetadataV1({
    nodeId: '44444444-4444-4444-8444-444444444444',
    platform: 'linux',
    arch: 'x64',
    runtimeMode: { kind: 'desktop' },
  });
  assert.equal(getProductionProjectOperationReadiness().registered.length, 37);
  for (const capability of PROJECT_OPERATION_AUTHORITY_CAPABILITIES) {
    assert.equal(available.capabilities.includes(capability), true);
  }
});

test('creating a production registry with any missing family action fails closed', () => {
  const implementations = completeImplementations([]);
  delete implementations.pty.resize;
  assert.throws(
    () => createProductionProjectOperationHandlers(implementations),
    (error) => error?.code === 'project_operation_handlers_incomplete'
      && error?.operationType === 'pty.resize',
  );
});

test('structured command records cross only the command-configuration boundary', async () => {
  const implementations = completeImplementations([]);
  implementations.queue.output = async () => ({ outputCursor: 0, data: { output: '', complete: true } });
  const handlers = createProductionProjectOperationHandlers(implementations);
  const executor = new ProjectOperationAuthorityExecutorV1({
    handlers,
    journal: new ProjectOperationJournalV1({ persist: false }),
    localAuthority: {
      authorityNodeId: authority.authorityNodeId,
      platform: 'linux',
      environment: 'wsl2',
      nodeKind: 'wsl-node',
    },
    loadConfigFn: () => ({
      projects: {
        'authority-only': {
          path: authority.canonicalPath,
          authority: {
            ...authority,
            availability: 'available',
            capabilities: Object.values(PROJECT_OPERATION_CAPABILITIES),
          },
        },
      },
    }),
  });
  const base = {
    projectId: authority.projectId,
    registrationId: authority.registrationId,
    expectedRegistrationRevision: authority.registrationRevision,
    intendedAuthorityNodeId: authority.authorityNodeId,
  };
  const structured = createProjectOperationEnvelopeV1({
    ...base,
    requestId: 'request-structured-command',
    idempotencyId: 'mutation-structured-command',
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['managed-command.write'],
    operationType: 'managed-command.write',
    payload: {
      serverName: 'fixture',
      expectedGeneration: 1,
      commandRecord: {
        schemaVersion: 1,
        mode: 'exec',
        executable: '/usr/bin/node',
        args: ['fixture.mjs'],
        cwd: { base: 'project', relative: '.' },
      },
    },
  });
  const structuredResult = await executor.execute(structured, {
    authenticated: true,
    authenticatedRequesterNodeId: '55555555-5555-4555-8555-555555555555',
  });
  assert.equal(structuredResult.status, 'completed', JSON.stringify(structuredResult));
  const zeroCursor = createProjectOperationEnvelopeV1({
    ...base,
    requestId: 'request-zero-cursor',
    idempotencyId: 'mutation-zero-cursor',
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['queue.output'],
    operationType: 'queue.output',
    payload: { resourceId: 'queue_1', cursor: 0, limit: 10 },
  });
  const zeroCursorResult = await executor.execute(zeroCursor, {
    authenticated: true,
    authenticatedRequesterNodeId: '55555555-5555-4555-8555-555555555555',
  });
  assert.equal(zeroCursorResult.outputCursor, 0);

  assert.throws(() => createProjectOperationEnvelopeV1({
    ...base,
    requestId: 'request-raw-command',
    idempotencyId: 'mutation-raw-command',
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['settings.write'],
    operationType: 'settings.write',
    payload: { expectedGeneration: 1, patch: { command: 'node fixture.mjs' } },
  }), (error) => error?.code === 'protocol_incompatible');
});
