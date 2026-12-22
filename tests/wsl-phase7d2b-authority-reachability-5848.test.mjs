import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import {
  ManagedServerEndpointAuthorityV1,
  _managedServerEndpointInternalsForTests,
} from '../src/managed-server-endpoint-authority.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const SCRATCH = join(process.cwd(), '.orbit', 'tmp');

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return Number(server.address().port);
}

async function fixture(t) {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, 'phase7d2b-authority-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authority = new ManagedServerEndpointAuthorityV1({
    storePath: join(dir, 'endpoints.json'),
    namespaceIdentity: () => 'linux-netns:12345678',
  });
  const reservation = await authority.reserve({
    slug: 'native-linux',
    name: 'development',
    authorityNodeId: AUTHORITY,
    request: { protocol: 'http', bindClass: 'loopback' },
  });
  const port = reservation.authorityPort;
  reservation.release();
  const server = createServer((_req, res) => res.end('ready'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = authority.beginExecution(reservation, {
    executionId: 'execution_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    processIdentity: { pid: 999, startMarker: 'linux-proc-start-identity' },
    processTreeIdentity: 'tree_identity_aaaaaaaa',
  });
  authority.updateReadiness('native-linux', 'development', {
    endpointGeneration: endpoint.endpointGeneration,
    readiness: 'ready',
    listenerIdentity: 'listener_identity_aaaaaaaa',
  });
  return { authority, endpoint: authority.status('native-linux', 'development').endpoint };
}

test('authority nonce proof is bound to the complete current endpoint identity', async (t) => {
  const { authority, endpoint } = await fixture(t);
  const nonce = 'nonce_abcdefghijklmnopqrstuvwxyz123456';
  const proof = await authority.authorizeReachability('native-linux', 'development', {
    reachabilityNonce: nonce,
    ...endpoint,
  });
  assert.deepEqual(proof.endpoint, endpoint);
  assert.equal(
    proof.nonceDigest,
    _managedServerEndpointInternalsForTests.reachabilityIdentity(endpoint, nonce),
  );
  assert.doesNotMatch(JSON.stringify(proof), /canonicalPath|projectPath|command|stdout|stderr|token|credential/i);
});

test('wrong server, execution, process-start, namespace, protocol, port, bind, readiness, and generation cannot reuse a proof', async (t) => {
  const { authority, endpoint } = await fixture(t);
  const cases = {
    serverId: 'server_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    executionId: 'execution_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    processStartIdentity: 'd'.repeat(64),
    authorityNodeId: CONTROLLER,
    networkNamespaceId: 'linux-netns:87654321',
    protocol: 'https',
    authorityPort: endpoint.authorityPort + 1,
    bindClass: 'node_lan',
    readiness: 'starting',
    endpointGeneration: endpoint.endpointGeneration + 1,
  };
  for (const [field, value] of Object.entries(cases)) {
    await assert.rejects(
      authority.authorizeReachability('native-linux', 'development', {
        reachabilityNonce: `nonce_${field}_abcdefghijklmnop`,
        ...endpoint,
        [field]: value,
      }),
      (error) => (
        field === 'endpointGeneration'
          ? error.code === 'generation_conflict'
          : error.code === 'operation_interrupted'
      ),
      field,
    );
  }
});

test('stopped, interrupted, and locally unreachable authority endpoints remain distinct', async (t) => {
  const stoppedFixture = await fixture(t);
  stoppedFixture.authority.updateReadiness('native-linux', 'development', {
    endpointGeneration: stoppedFixture.endpoint.endpointGeneration,
    readiness: 'stopped',
  });
  await assert.rejects(
    stoppedFixture.authority.authorizeReachability('native-linux', 'development', {
      reachabilityNonce: 'nonce_stopped_abcdefghijklmnop',
      ...stoppedFixture.endpoint,
    }),
    { code: 'server_stopped' },
  );

  const interruptedFixture = await fixture(t);
  interruptedFixture.authority.updateReadiness('native-linux', 'development', {
    endpointGeneration: interruptedFixture.endpoint.endpointGeneration,
    readiness: 'interrupted',
  });
  await assert.rejects(
    interruptedFixture.authority.authorizeReachability('native-linux', 'development', {
      reachabilityNonce: 'nonce_interrupted_abcdefghijklmnop',
      ...interruptedFixture.endpoint,
      readiness: 'interrupted',
    }),
    { code: 'operation_interrupted' },
  );

  const unreachableFixture = await fixture(t);
  const status = unreachableFixture.authority.status('native-linux', 'development');
  await assert.rejects(
    unreachableFixture.authority.authorizeReachability('native-linux', 'development', {
      reachabilityNonce: 'nonce_unreachable_abcdefghijklmnop',
      ...status.endpoint,
    }, {
      connect: () => {
        throw Object.assign(new Error('unreachable'), { code: 'ECONNREFUSED' });
      },
    }),
    { code: 'server_unreachable' },
  );
});

test('arbitrary URL, host, scheme text, and output-derived endpoint fields are rejected at the authenticated operation boundary', async () => {
  const { readFileSync } = await import('node:fs');
  const adapters = readFileSync(new URL('../src/project-operation-adapters.js', import.meta.url), 'utf8');
  const production = readFileSync(new URL('../src/project-operation-production.js', import.meta.url), 'utf8');
  assert.match(adapters, /'server\.status': \[[\s\S]*'reachabilityNonce'[\s\S]*'endpointGeneration'/);
  assert.doesNotMatch(adapters.slice(
    adapters.indexOf("'server.status': ["),
    adapters.indexOf("'server.logs':", adapters.indexOf("'server.status': [")),
  ), /url|host|command|output|log/i);
  assert.match(production, /managedServerEndpointAuthority\.authorizeReachability/);
  assert.doesNotMatch(production.slice(
    production.indexOf('status: async (authority, payload)'),
    production.indexOf('logs: async', production.indexOf('status: async (authority, payload)')),
  ), /new URL|stdout|stderr|command output|parse.*url/i);
});
