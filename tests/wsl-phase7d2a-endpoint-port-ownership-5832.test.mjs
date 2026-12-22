import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ManagedServerEndpointAuthorityV1,
  PORT_RESERVATION_CLASSES,
  _managedServerEndpointInternalsForTests,
} from '../src/managed-server-endpoint-authority.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const PROCESS = { pid: 4242, startMarker: '9001' };
const TREE = 'pgid:4242';

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7d2a-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new ManagedServerEndpointAuthorityV1({
    storePath: join(root, 'endpoints.json'),
    namespaceIdentity: () => 'linux-netns:7001',
    ...options,
  });
}

async function reserveAndBegin(t, patch = {}) {
  const authority = fixture(t, patch.options);
  const reservation = await authority.reserve({
    slug: 'native-linux',
    name: 'dev',
    authorityNodeId: AUTHORITY,
    request: patch.request || {},
  });
  const endpoint = authority.beginExecution(reservation, {
    executionId: patch.executionId || 'execution-one',
    processIdentity: PROCESS,
    processTreeIdentity: TREE,
  });
  reservation.release();
  return { authority, endpoint };
}

test('automatic authority allocation and an explicitly selected free port are native reservations', async (t) => {
  const authority = fixture(t);
  const automatic = await authority.reserve({
    slug: 'native-linux',
    name: 'auto',
    authorityNodeId: AUTHORITY,
    request: { protocol: 'http', bindClass: 'loopback' },
  });
  assert.ok(automatic.authorityPort > 0);
  assert.equal(automatic.host, '127.0.0.1');
  automatic.release();

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const selectedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const selected = await authority.reserve({
    slug: 'native-linux',
    name: 'selected',
    authorityNodeId: AUTHORITY,
    request: { authorityPort: selectedPort, protocol: 'https', bindClass: 'loopback' },
  });
  assert.equal(selected.authorityPort, selectedPort);
  assert.equal(selected.protocol, 'https');
  selected.release();
});

test('an occupied selected authority port returns port_collision and never disturbs its holder', async (t) => {
  const holder = createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  t.after(() => holder.close());
  const port = holder.address().port;
  const authority = fixture(t);
  await assert.rejects(
    authority.reserve({
      slug: 'native-linux',
      name: 'collision',
      authorityNodeId: AUTHORITY,
      request: { authorityPort: port },
    }),
    (error) => error.code === 'port_collision' && error.authorityPort === port,
  );
  assert.equal(holder.listening, true);
});

test('the same numeric port is independent across distinct authority namespaces', async (t) => {
  const sockets = [];
  const authority = fixture(t, {
    listen: async ({ port }) => {
      const socket = { close() {} };
      sockets.push(socket);
      return { socket, port: port || 32123 };
    },
  });
  const first = await authority.reserve({
    slug: 'one',
    name: 'dev',
    authorityNodeId: AUTHORITY,
    networkNamespaceId: 'linux-netns:one-7001',
    request: { authorityPort: 32123 },
  });
  const second = await authority.reserve({
    slug: 'two',
    name: 'dev',
    authorityNodeId: AUTHORITY,
    networkNamespaceId: 'linux-netns:two-7002',
    request: { authorityPort: 32123 },
  });
  assert.notEqual(first.identity, second.identity);
  first.release();
  second.release();
});

test('protocol, bind class, port bounds, and arbitrary endpoint text are rejected structurally', async (t) => {
  const authority = fixture(t);
  for (const request of [
    { protocol: 'ftp' },
    { bindClass: 'public' },
    { authorityPort: 0 },
    { authorityPort: 65536 },
    { url: 'http://attacker.invalid:1234' },
    { host: 'attacker.invalid' },
    { scheme: 'file' },
    { output: 'Listening on http://127.0.0.1:9999' },
  ]) {
    await assert.rejects(
      authority.reserve({ slug: 'native-linux', name: 'bad', authorityNodeId: AUTHORITY, request }),
      (error) => ['protocol_incompatible', 'capability_unsupported'].includes(error.code),
    );
  }
  await assert.rejects(
    authority.reserve({
      slug: 'native-linux',
      name: 'lan',
      authorityNodeId: AUTHORITY,
      request: { bindClass: 'node_lan' },
    }),
    (error) => error.code === 'capability_unsupported',
  );
  const lan = await authority.reserve({
    slug: 'native-linux',
    name: 'lan',
    authorityNodeId: AUTHORITY,
    nodeLanEnabled: true,
    request: { bindClass: 'node_lan', protocol: 'https' },
  });
  assert.equal(lan.host, '0.0.0.0');
  lan.release();
});

test('endpoint generation advances and stale generations cannot describe or control replacements', async (t) => {
  const authority = fixture(t);
  const firstReservation = await authority.reserve({
    slug: 'native-linux', name: 'dev', authorityNodeId: AUTHORITY,
  });
  const first = authority.beginExecution(firstReservation, {
    executionId: 'execution-one', processIdentity: PROCESS, processTreeIdentity: TREE,
  });
  firstReservation.release();
  const secondReservation = await authority.reserve({
    slug: 'native-linux', name: 'dev', authorityNodeId: AUTHORITY,
  });
  const second = authority.beginExecution(secondReservation, {
    executionId: 'execution-two',
    processIdentity: { pid: 4343, startMarker: '9002' },
    processTreeIdentity: 'pgid:4343',
  });
  secondReservation.release();
  assert.equal(second.serverId, first.serverId);
  assert.equal(second.endpointGeneration, first.endpointGeneration + 1);
  assert.throws(() => authority.assertLiveControl('native-linux', 'dev', {
    serverId: first.serverId,
    executionId: first.executionId,
    processStartIdentity: first.processStartIdentity,
    expectedEndpointGeneration: first.endpointGeneration,
    callerNodeId: CONTROLLER,
  }), (error) => error.code === 'generation_conflict');
});

test('exact stop is single durable terminal work and rejects wrong process, generation, or caller identity', async (t) => {
  const { authority, endpoint } = await reserveAndBegin(t);
  const control = {
    serverId: endpoint.serverId,
    executionId: endpoint.executionId,
    processStartIdentity: endpoint.processStartIdentity,
    expectedEndpointGeneration: endpoint.endpointGeneration,
    idempotencyKey: 'stop-one',
    callerNodeId: CONTROLLER,
  };
  assert.throws(
    () => authority.assertLiveControl('native-linux', 'dev', { ...control, processStartIdentity: 'tampered' }),
    (error) => error.code === 'operation_interrupted',
  );
  assert.throws(
    () => authority.assertLiveControl('native-linux', 'dev', { ...control, callerNodeId: 'display-label' }),
    (error) => error.code === 'protocol_incompatible',
  );
  const stopped = authority.completeStop('native-linux', 'dev', control);
  assert.equal(stopped.stopped, true);
  const replay = authority.completeStop('native-linux', 'dev', control);
  assert.equal(replay.replayed, true);
  assert.equal(authority.status('native-linux', 'dev').endpoint.readiness, 'stopped');
});

test('restart reconciliation preserves only the exact execution, tree, listener, namespace, and generation', async (t) => {
  const { authority, endpoint } = await reserveAndBegin(t);
  const exact = {
    owner: 'verified',
    executionId: endpoint.executionId,
    processStartIdentity: endpoint.processStartIdentity,
    processTreeIdentity: TREE,
    listenerIdentity: 'listener-owner-one',
    networkNamespaceId: endpoint.networkNamespaceId,
    endpointGeneration: endpoint.endpointGeneration,
  };
  assert.equal(authority.reconcile('native-linux', 'dev', exact).state, 'preserved');

  for (const patch of [
    { owner: 'unverifiable' },
    { processStartIdentity: 'pid-reused' },
    { processTreeIdentity: 'pgid:9999' },
    { listenerIdentity: null },
    { networkNamespaceId: 'linux-netns:other' },
    { endpointGeneration: endpoint.endpointGeneration + 1 },
  ]) {
    const next = await reserveAndBegin(t, { executionId: randomExecution(patch) });
    const candidate = {
      ...exact,
      executionId: next.endpoint.executionId,
      processStartIdentity: next.endpoint.processStartIdentity,
      networkNamespaceId: next.endpoint.networkNamespaceId,
      endpointGeneration: next.endpoint.endpointGeneration,
      ...patch,
    };
    assert.equal(next.authority.reconcile('native-linux', 'dev', candidate).state, 'interrupted');
    assert.equal(next.authority.status('native-linux', 'dev').failure.code, 'operation_interrupted');
  }
});

test('dead durable owners become terminal without process signaling and reservation classes remain separate', async (t) => {
  const { authority, endpoint } = await reserveAndBegin(t);
  const reconciled = authority.reconcile('native-linux', 'dev', {
    owner: 'dead',
    endpointGeneration: endpoint.endpointGeneration,
  });
  assert.equal(reconciled.state, 'dead');
  assert.equal(reconciled.endpoint.readiness, 'stopped');
  assert.deepEqual(PORT_RESERVATION_CLASSES, [
    'service_control_plane',
    'managed_server',
    'browser_forwarding',
    'developer_tools',
  ]);
});

test('port identity includes authority, namespace, protocol, and numeric port', () => {
  const { reservationKey } = _managedServerEndpointInternalsForTests;
  const base = reservationKey(AUTHORITY, 'linux-netns:7001', 'http', 3000);
  assert.notEqual(base, reservationKey(AUTHORITY, 'linux-netns:7002', 'http', 3000));
  assert.notEqual(base, reservationKey(CONTROLLER, 'linux-netns:7001', 'http', 3000));
  assert.notEqual(base, reservationKey(AUTHORITY, 'linux-netns:7001', 'https', 3000));
});

function randomExecution(patch) {
  return `execution-${Object.keys(patch).join('-')}-${String(Object.values(patch)[0])}`;
}
