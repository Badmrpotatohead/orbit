import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { productionProjectOperationPayloadFields } from '../src/project-operation-adapters.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('authenticated server operations carry structured endpoint selection and exact-stop ownership', () => {
  const fields = productionProjectOperationPayloadFields();
  assert.deepEqual(fields['server.start'], [
    'serverName', 'expectedGeneration', 'protocol', 'authorityPort', 'bindClass',
  ]);
  for (const field of [
    'serverId',
    'executionId',
    'processStartIdentity',
    'expectedEndpointGeneration',
    'idempotencyKey',
    'callerNodeId',
  ]) {
    assert.ok(fields['server.stop'].includes(field));
    assert.ok(fields['server.restart'].includes(field));
  }
});

test('the authority response exposes the endpoint object and never constructs a controller URL', () => {
  const production = source('src/project-operation-production.js');
  const serverBlock = production.slice(
    production.indexOf('    server: {'),
    production.indexOf('    release: {'),
  );
  assert.match(serverBlock, /data: \{ status: 'running', endpoint: started\.endpoint \|\| null \}/);
  assert.match(serverBlock, /expectedEndpointGeneration/);
  assert.match(serverBlock, /authentication_failed/);
  assert.doesNotMatch(serverBlock, /localhost|browser|forward/i);
  assert.equal(serverBlock.includes('http://'), false);
  assert.equal(serverBlock.includes('https://'), false);
});

test('WSL start is authenticated and authority-selected PORT and HOST stay typed environment literals', () => {
  const servers = source('src/servers.js');
  assert.match(servers, /WSL managed servers require an authenticated authority operation/);
  assert.match(servers, /managedServerEndpointAuthority\.reserve/);
  assert.match(servers, /PORT: \{ kind: 'literal', value: String\(endpointReservation\.authorityPort\) \}/);
  assert.match(servers, /HOST: \{ kind: 'literal', value: endpointReservation\.host \}/);
  assert.match(servers, /listenerOwnership/);
  assert.match(servers, /exactEndpointOwnerVerified/);
  assert.doesNotMatch(
    servers.slice(servers.indexOf('if (endpointAuthority)'), servers.indexOf('if (venvPreflight?.blocked)')),
    /(?:new URL|command.*match|stdout.*port)/i,
  );
});

test('signed durable records bind endpoint, execution, process, listener namespace, and generation identity', () => {
  const registry = source('src/dev-server-registry.js');
  for (const field of [
    'serverId',
    'executionId',
    'processStartIdentity',
    'authorityNodeId',
    'networkNamespaceId',
    'protocol',
    'authorityPort',
    'bindClass',
    'readiness',
    'endpointGeneration',
    'listenerIdentity',
    'reservationClass',
  ]) {
    assert.match(registry, new RegExp(`record\\.${field}`));
  }
  assert.match(registry, /process-identity-mismatch/);
  assert.match(registry, /expected\.endpointGeneration/);
  const servers = source('src/servers.js');
  assert.match(servers, /if \(!e \|\| e !== entry\) return;/);
});

test('server projection stays structured while the later 7D2b UI opens only through its controller action', () => {
  const servers = source('src/servers.js');
  assert.match(servers, /endpoint: entry\.endpoint \|\| null/);
  assert.match(servers, /endpointFailure: entry\.endpointFailure \|\| null/);

  const dashboard = source('src/dashboard.html');
  assert.match(dashboard, /if \(sv\?\.endpoint\) return sv\.endpoint\.authorityPort \|\| null/);
  assert.match(dashboard, /_srvMetricHTML\('Authority'/);
  assert.match(dashboard, /_srvMetricHTML\('Authority port'/);
  assert.match(dashboard, /_srvMetricHTML\('Bind'/);
  assert.match(dashboard, /_srvMetricHTML\('Readiness'/);
  assert.match(dashboard, /effectivePort && isRunning && !authorityEndpoint/);
  assert.match(dashboard, /authorityEndpoint \? \(window\.BrowserControllerUI\?\.actionHtml/);
  assert.match(dashboard, /effectivePort && isRunning && !authorityEndpoint \? `<button onclick="pdBrowserOpenUrl/);
});

test('Windows and Mac compatibility remains on the legacy server path', () => {
  const servers = source('src/servers.js');
  assert.match(servers, /if \(isWslNodeMode\(\) && !endpointAuthority\?\.authenticated\)/);
  assert.match(servers, /if \(serverConfig\.port && !endpointReservation\)/);
  assert.match(servers, /else if \(isWslNodeMode\(\)\)/);
});

test('routing active-work fencing includes live authority endpoints', () => {
  const production = source('src/project-operation-production.js');
  assert.match(
    production,
    /entry\.endpoint && \['running', 'starting', 'stopping'\]\.includes\(entry\.status\)/,
  );
});

test('controller disconnect and application close do not call managed-server stop', () => {
  const controller = source('src/editor-controller.js');
  const routing = source('src/project-operation-routing.js');
  assert.doesNotMatch(controller, /disconnect[\s\S]{0,300}stopServer/);
  assert.doesNotMatch(routing, /disconnect[\s\S]{0,300}stopServer/);
  const unit = source('scripts/wsl-node/orbit-node.service');
  assert.match(unit, /^KillMode=process$/m);
});
