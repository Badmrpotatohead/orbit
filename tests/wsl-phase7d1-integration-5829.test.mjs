import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildNodeMetadataV1 } from '../src/node-capabilities.js';
import {
  EDITOR_AUTHORITY_CAPABILITY,
  EDITOR_CONTROLLER_CAPABILITY,
  VSCODE_WSL_OPEN_CAPABILITY,
  createEditorOpenRequestV1,
} from '../src/editor-controller.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const REGISTRATION = 'registration_55555555-5555-4555-8555-555555555555';
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const relaySource = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
const harnessSource = readFileSync(
  new URL('../scripts/wsl-node/phase7d1-editor-controller-live.mjs', import.meta.url),
  'utf8',
);

test('Windows negotiates only the versioned controller and WSL-aware editor capabilities', () => {
  const metadata = buildNodeMetadataV1({
    nodeId: CONTROLLER,
    platform: 'win32',
    runtimeMode: { kind: 'desktop' },
  });
  assert.ok(metadata.capabilities.includes(EDITOR_CONTROLLER_CAPABILITY));
  assert.ok(metadata.capabilities.includes(VSCODE_WSL_OPEN_CAPABILITY));
  const linux = buildNodeMetadataV1({
    nodeId: AUTHORITY,
    platform: 'linux',
    runtimeMode: { kind: 'wsl-node', nodeId: AUTHORITY },
  });
  assert.ok(linux.capabilities.includes(EDITOR_AUTHORITY_CAPABILITY));
  assert.equal(linux.capabilities.includes(EDITOR_CONTROLLER_CAPABILITY), false);
});

test('controller requests contain no editor identity, executable, shell, absolute path, or display-label authority', () => {
  const request = createEditorOpenRequestV1({
    projectId: PROJECT,
    registrationId: REGISTRATION,
    expectedRegistrationRevision: 2,
    expectedRoutingGeneration: 3,
    intendedAuthorityNodeId: AUTHORITY,
    controllerNodeId: CONTROLLER,
    relativePath: 'src/app.js',
    line: 7,
    column: 9,
  });
  assert.deepEqual(Object.keys(request).sort(), [
    'column',
    'controllerNodeId',
    'editorCapability',
    'expectedRegistrationRevision',
    'expectedRoutingGeneration',
    'intendedAuthorityNodeId',
    'line',
    'projectId',
    'registrationId',
    'relativePath',
    'requestId',
    'requestVersion',
    'requiredCapability',
  ].sort());
  assert.doesNotMatch(JSON.stringify(request), /Code\.exe|editorId|executable|shell|authorityLabel|nodeLabel|projectName|\\\\wsl|\/mnt|\/home|\/var/i);
});

test('production server binds editor work into rerouting and exposes only localhost controller routes', () => {
  assert.match(serverSource, /editorAuthorizationAuthority\.hasActiveWork\(\{ projectId \}\)/);
  assert.match(serverSource, /app\.get\('\/api\/editor-controller\/v1\/status', requireLocalhost/);
  assert.match(serverSource, /app\.post\('\/api\/editor-controller\/v1\/open', requireLocalhost/);
  assert.match(serverSource, /onEditorAuthority:/);
  assert.match(serverSource, /requestEditorAuthority\(action, request, targetNodeId/);
  assert.match(serverSource, /projectBindings\?\.\[projection\?\.projectId\]/);
  assert.match(serverSource, /configuredBinding\?\.authorityNodeId === projection\?\.authorityNodeId/);
  const editorRoutes = serverSource.slice(
    serverSource.indexOf("app.get('/api/editor-controller/v1/status'"),
    serverSource.indexOf('// â”€â”€ Request pipeline', serverSource.indexOf("app.get('/api/editor-controller/v1/status'")),
  );
  assert.doesNotMatch(editorRoutes, /safePath|readFile|realpath|\\\\wsl|UNC|spawn|shell|executable|pathDisplay/);
});

test('relay transport authenticates authority responses and has no local or compatibility fallback', () => {
  assert.match(relaySource, /project:editor-authority:request/);
  assert.match(relaySource, /project:editor-authority:response/);
  assert.match(relaySource, /authenticatedControllerNodeId: requesterNodeId/);
  assert.match(relaySource, /sourceNodeId !== pending\.authorityNodeId/);
  const transport = relaySource.slice(
    relaySource.indexOf('export function requestEditorAuthority'),
    relaySource.indexOf('export function requestProjectRouting', relaySource.indexOf('export function requestEditorAuthority')),
  );
  assert.doesNotMatch(transport, /compatibilityExecutor|localExecutor|alternate|fallback|projectPath|canonicalPath|\\\\wsl|\/mnt/);
});

test('bounded production harness uses a non-visible acceptor and proves all required negative outcomes', () => {
  assert.match(harnessSource, /nonVisibleControlledAcceptor:\s*true/);
  assert.match(harnessSource, /options\.shell === false/);
  assert.match(harnessSource, /traversal\.code/);
  assert.match(harnessSource, /symlinkEscape\.code/);
  assert.match(harnessSource, /wrongController\.code/);
  assert.match(harnessSource, /offline\.code/);
  assert.match(harnessSource, /rerouted\.code/);
  assert.match(harnessSource, /controllerReconnect:\s*true/);
  assert.match(harnessSource, /linuxWorkCancelled:\s*false/);
  assert.doesNotMatch(harnessSource, /Start-Process|openExternal|showItemInFolder|playwright|puppeteer|robotjs/);
});
