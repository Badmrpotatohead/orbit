import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  EDITOR_AUTHORITY_CAPABILITY,
  EDITOR_CONTROLLER_CAPABILITY,
  EDITOR_POSITION_MAX,
  VSCODE_WSL_OPEN_CAPABILITY,
  EditorAuthorizationAuthorityV1,
  WindowsEditorControllerV1,
  canonicalizeAuthorizedEditorFile,
  createEditorOpenRequestV1,
  resolveAllowlistedWindowsEditor,
  validateEditorOpenRequestV1,
  vscodeWslArgv,
} from '../src/editor-controller.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const OTHER_CONTROLLER = '33333333-3333-4333-8333-333333333333';
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const REGISTRATION = 'registration_55555555-5555-4555-8555-555555555555';
const VSCODE = 'C:\\Users\\Fixture\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';

const directory = Object.freeze({
  isDirectory: () => true,
  isSymbolicLink: () => false,
  isFile: () => false,
});
const regularFile = Object.freeze({
  isDirectory: () => false,
  isSymbolicLink: () => false,
  isFile: () => true,
});
const notRegular = Object.freeze({
  isDirectory: () => false,
  isSymbolicLink: () => false,
  isFile: () => false,
});

function fakeFs({
  files = ['/project/README.md', '/project/src/app.js'],
  directories = [],
  devices = [],
  realpaths = {},
  fsType = 0xef53,
} = {}) {
  const fileSet = new Set(files);
  const directorySet = new Set(['/project', ...directories]);
  const deviceSet = new Set(devices);
  return {
    realpath(value) {
      if (realpaths[value]) return realpaths[value];
      if (fileSet.has(value) || directorySet.has(value) || deviceSet.has(value)) return value;
      const error = new Error('missing');
      error.code = 'ENOENT';
      throw error;
    },
    lstat(value) {
      if (directorySet.has(value)) return directory;
      if (fileSet.has(value)) return regularFile;
      if (deviceSet.has(value)) return notRegular;
      const error = new Error('missing');
      error.code = 'ENOENT';
      throw error;
    },
    statfs: () => ({ type: fsType }),
  };
}

function config(overrides = {}) {
  return {
    projects: {
      fixture: {
        path: '/project',
        authority: {
          schemaVersion: 1,
          projectId: PROJECT,
          registrationId: REGISTRATION,
          registrationRevision: 4,
          authorityNodeId: AUTHORITY,
          canonicalPath: '/project',
          availability: 'available',
          capabilities: [EDITOR_AUTHORITY_CAPABILITY],
          routing: {
            schemaVersion: 1,
            generation: 7,
            committedAuthorityNodeId: AUTHORITY,
            state: 'active',
          },
          ...overrides,
        },
      },
    },
  };
}

function request(overrides = {}) {
  return createEditorOpenRequestV1({
    requestId: 'editor-request-5829',
    projectId: PROJECT,
    registrationId: REGISTRATION,
    expectedRegistrationRevision: 4,
    expectedRoutingGeneration: 7,
    intendedAuthorityNodeId: AUTHORITY,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
    line: 12,
    column: 4,
    ...overrides,
  });
}

function authorityFixture({
  nowValue = 10_000,
  configValue = config(),
  pathValidation = fakeFs(),
} = {}) {
  let now = nowValue;
  let currentConfig = configValue;
  const audit = [];
  const authority = new EditorAuthorizationAuthorityV1({
    key: Buffer.alloc(32, 7),
    now: () => now,
    loadConfigFn: () => currentConfig,
    localAuthority: {
      authorityNodeId: AUTHORITY,
      platform: 'linux',
      environment: 'wsl2',
      nodeKind: 'wsl-node',
    },
    audit: { record: (entry) => audit.push(structuredClone(entry)) },
    pathValidation,
  });
  const authentication = {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER,
  };
  return {
    authority,
    audit,
    authentication,
    setNow: (value) => { now = value; },
    setConfig: (value) => { currentConfig = value; },
  };
}

test('valid root and nested files are authorized with exact clamped positions and opaque output', () => {
  const fixture = authorityFixture();
  const root = fixture.authority.authorize(request(), fixture.authentication);
  assert.equal(root.status, 'completed');
  assert.equal(root.data.relativePath, 'README.md');
  assert.equal(root.data.line, 12);
  assert.equal(root.data.column, 4);
  const nested = fixture.authority.authorize(request({
    requestId: 'nested-request',
    relativePath: 'src/app.js',
    line: 0,
    column: Number.MAX_SAFE_INTEGER,
  }), fixture.authentication);
  assert.equal(nested.status, 'completed');
  assert.equal(nested.data.relativePath, 'src/app.js');
  assert.equal(nested.data.line, 1);
  assert.equal(nested.data.column, EDITOR_POSITION_MAX);
  const serialized = JSON.stringify(nested);
  assert.doesNotMatch(serialized, /\/project|file contents|Code\.exe|--remote|uncPath|canonicalPath/);
});

test('absolute, traversal, UNC, drive, mount, drvfs, malformed, and escaped symlink paths are rejected', () => {
  const invalid = [
    ['/etc/passwd', 'path_invalid'],
    ['../secret', 'path_outside_project'],
    ['src/../secret', 'path_outside_project'],
    ['\\\\wsl$\\Ubuntu\\project\\README.md', 'path_invalid'],
    ['C:\\project\\README.md', 'path_invalid'],
    ['/mnt/c/project/README.md', 'path_invalid'],
    ['mnt/c/project/README.md', 'path_invalid'],
    ['drvfs:README.md', 'path_invalid'],
    ['9p:README.md', 'path_invalid'],
    ['./README.md', 'path_invalid'],
    ['src//app.js', 'path_invalid'],
  ];
  for (const [relativePath, code] of invalid) {
    assert.throws(() => canonicalizeAuthorizedEditorFile(relativePath, '/project', fakeFs()), { code });
  }
  assert.throws(() => canonicalizeAuthorizedEditorFile('escape.js', '/project', fakeFs({
    files: ['/outside/escape.js'],
    realpaths: { '/project/escape.js': '/outside/escape.js' },
  })), { code: 'path_outside_project' });
  assert.throws(() => canonicalizeAuthorizedEditorFile('README.md', '/mnt/c/project', fakeFs()), {
    code: 'path_outside_project',
  });
  assert.throws(() => canonicalizeAuthorizedEditorFile('README.md', '/project', fakeFs({ fsType: 0x01021997 })), {
    code: 'path_outside_project',
  });
});

test('directories, devices, sockets, missing files, and unregistered roots are rejected', () => {
  assert.throws(() => canonicalizeAuthorizedEditorFile('src', '/project', fakeFs({
    files: [],
    directories: ['/project/src'],
  })), { code: 'file_unavailable' });
  for (const device of ['device', 'socket']) {
    assert.throws(() => canonicalizeAuthorizedEditorFile(device, '/project', fakeFs({
      files: [],
      devices: [`/project/${device}`],
    })), { code: 'file_unavailable' });
  }
  assert.throws(() => canonicalizeAuthorizedEditorFile('missing.js', '/project', fakeFs()), {
    code: 'file_unavailable',
  });
  const absent = authorityFixture({ configValue: { projects: {} } });
  assert.equal(absent.authority.authorize(request(), absent.authentication).code, 'file_unavailable');
});

test('signing, one-use consumption, replay, expiry, tampering, and wrong controller fail distinctly', () => {
  const fixture = authorityFixture();
  const issued = fixture.authority.authorize(request(), fixture.authentication);
  const consume = (overrides = {}, authentication = fixture.authentication) => fixture.authority.consume({
    requestId: 'consume-5829',
    authorization: issued.data.authorization,
    authorizationId: issued.data.authorizationId,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
    ...overrides,
  }, authentication);
  assert.equal(consume().status, 'completed');
  assert.equal(consume().code, 'authorization_consumed');

  const tampered = authorityFixture();
  const signed = tampered.authority.authorize(request(), tampered.authentication);
  assert.equal(tampered.authority.consume({
    requestId: 'tampered',
    authorization: `${signed.data.authorization.slice(0, -1)}x`,
    authorizationId: signed.data.authorizationId,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
  }, tampered.authentication).code, 'authorization_invalid');

  const expired = authorityFixture();
  const expiring = expired.authority.authorize(request(), expired.authentication);
  expired.setNow(50_000);
  assert.equal(expired.authority.consume({
    requestId: 'expired',
    authorization: expiring.data.authorization,
    authorizationId: expiring.data.authorizationId,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
  }, expired.authentication).code, 'authorization_expired');

  const wrong = authorityFixture();
  const wrongIssued = wrong.authority.authorize(request(), wrong.authentication);
  assert.equal(wrong.authority.consume({
    requestId: 'wrong-controller',
    authorization: wrongIssued.data.authorization,
    authorizationId: wrongIssued.data.authorizationId,
    controllerNodeId: OTHER_CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
  }, {
    authenticated: true,
    authenticatedControllerNodeId: OTHER_CONTROLLER,
  }).code, 'authorization_invalid');
});

test('registration, generation, reroute, controller, and capability changes invalidate authorization', () => {
  const cases = [
    ['registration', { registrationId: 'registration_66666666-6666-4666-8666-666666666666' }],
    ['generation', { routing: { schemaVersion: 1, generation: 8, committedAuthorityNodeId: AUTHORITY, state: 'active' } }],
    ['reroute', { routing: { schemaVersion: 1, generation: 7, committedAuthorityNodeId: AUTHORITY, state: 'prepared_source' } }],
    ['capability', { capabilities: [] }],
  ];
  for (const [name, authorityChanges] of cases) {
    const fixture = authorityFixture();
    const issued = fixture.authority.authorize(request({ requestId: `issue-${name}` }), fixture.authentication);
    fixture.setConfig(config(authorityChanges));
    const result = fixture.authority.consume({
      requestId: `consume-${name}`,
      authorization: issued.data.authorization,
      authorizationId: issued.data.authorizationId,
      controllerNodeId: CONTROLLER,
      editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
      relativePath: 'README.md',
    }, fixture.authentication);
    assert.equal(result.code, name === 'capability' ? 'capability_unsupported' : 'routing_conflict', name);
  }
  assert.throws(() => validateEditorOpenRequestV1({
    ...request(),
    editorCapability: 'request-selected-editor',
  }), { code: 'capability_unsupported' });
});

test('authorization and launch count as active work without mutating or cancelling Linux state', () => {
  const fixture = authorityFixture();
  const before = structuredClone(config());
  const issued = fixture.authority.authorize(request(), fixture.authentication);
  assert.equal(fixture.authority.hasActiveWork({ projectId: PROJECT }), true);
  const consumed = fixture.authority.consume({
    requestId: 'consume-active',
    authorization: issued.data.authorization,
    authorizationId: issued.data.authorizationId,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
  }, fixture.authentication);
  assert.equal(consumed.status, 'completed');
  assert.equal(fixture.authority.hasActiveWork({ projectId: PROJECT }), true);
  fixture.authority.finalize({
    requestId: 'finalize-active',
    authorization: issued.data.authorization,
    authorizationId: issued.data.authorizationId,
    controllerNodeId: CONTROLLER,
    outcome: 'adapter_accepted',
  }, fixture.authentication);
  assert.equal(fixture.authority.hasActiveWork({ projectId: PROJECT }), false);
  assert.deepEqual(config(), before);

  const reconnect = authorityFixture();
  const pending = reconnect.authority.authorize(request(), reconnect.authentication);
  reconnect.authority.disconnectController(CONTROLLER);
  assert.equal(reconnect.authority.hasActiveWork({ projectId: PROJECT }), false);
  assert.equal(reconnect.authority.consume({
    requestId: 'after-disconnect',
    authorization: pending.data.authorization,
    authorizationId: pending.data.authorizationId,
    controllerNodeId: CONTROLLER,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: 'README.md',
  }, reconnect.authentication).code, 'authorization_consumed');
  assert.equal(reconnect.authority.authorize(request({ requestId: 'after-reconnect' }), reconnect.authentication).status, 'completed');
});

test('fixed executable and structured argv bind exactly to authenticated WSL distribution and relative location', async () => {
  const fixture = authorityFixture();
  const launches = [];
  const spawnImpl = (executable, argv, options) => {
    launches.push({ executable, argv: [...argv], options: { ...options } });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const controller = new WindowsEditorControllerV1({
    controllerNodeId: CONTROLLER,
    selectedEditorId: 'vscode',
    configuredExecutable: VSCODE,
    env: { LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local' },
    exists: (value) => value === VSCODE,
    spawnImpl,
    audit: { record() {} },
    authorizeRemote: (value) => fixture.authority.authorize(value, fixture.authentication),
    consumeRemote: (value) => fixture.authority.consume(value, fixture.authentication),
    finalizeRemote: (value) => fixture.authority.finalize(value, fixture.authentication),
  });
  const result = await controller.open({
    projection: {
      projectId: PROJECT,
      registrationId: REGISTRATION,
      registrationRevision: 4,
      routingGeneration: 7,
      authorityNodeId: AUTHORITY,
      platform: 'linux',
      environment: 'wsl2',
    },
    authorityBinding: {
      projectId: PROJECT,
      authorityNodeId: AUTHORITY,
      authorityLabel: 'Linux workstation',
      distribution: 'Ubuntu-22.04',
      remoteProjectRoot: '/project',
      online: true,
      capabilities: [EDITOR_AUTHORITY_CAPABILITY],
    },
    relativePath: 'src/app.js',
    line: 90,
    column: 7,
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.accepted, true);
  assert.deepEqual(launches, [{
    executable: VSCODE,
    argv: ['--reuse-window', '--remote', 'wsl+Ubuntu-22.04', '--goto', '/project/src/app.js:90:7'],
    options: { shell: false, windowsHide: true, stdio: 'ignore' },
  }]);
  assert.doesNotMatch(JSON.stringify(launches), /\\\\wsl|\/mnt|shell":true|cmd\.exe|powershell/i);
  assert.deepEqual(vscodeWslArgv({
    distribution: 'Ubuntu-22.04',
    authorityNodeId: AUTHORITY,
    projectId: PROJECT,
    remoteProjectRoot: '/project',
    relativePath: 'README.md',
    line: 2,
    column: 3,
  }), ['--reuse-window', '--remote', 'wsl+Ubuntu-22.04', '--goto', '/project/README.md:2:3']);
});

test('missing editor, disconnected controller, offline node, and launch rejection stay typed', async () => {
  assert.throws(() => resolveAllowlistedWindowsEditor({
    selectedEditorId: 'request.exe',
    exists: () => true,
  }), { code: 'editor_unavailable' });
  assert.throws(() => resolveAllowlistedWindowsEditor({
    selectedEditorId: 'vscode',
    configuredExecutable: 'C:\\Temp\\request-selected.exe',
    env: { LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local' },
    exists: () => true,
  }), { code: 'editor_unavailable' });
  const controller = new WindowsEditorControllerV1({
    controllerNodeId: CONTROLLER,
    selectedEditorId: 'vscode',
    configuredExecutable: VSCODE,
    env: { LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local' },
    exists: (value) => value === VSCODE,
  });
  assert.equal(controller.status({
    authorityBinding: { authorityNodeId: AUTHORITY, online: false, capabilities: [EDITOR_AUTHORITY_CAPABILITY] },
  }).code, 'node_offline');
  const disconnected = new WindowsEditorControllerV1({ controllerNodeId: 'invalid' });
  assert.equal(disconnected.status({ authorityBinding: {} }).code, 'controller_unavailable');

  const fixture = authorityFixture();
  const rejected = new WindowsEditorControllerV1({
    controllerNodeId: CONTROLLER,
    selectedEditorId: 'vscode',
    configuredExecutable: VSCODE,
    env: { LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local' },
    exists: (value) => value === VSCODE,
    spawnImpl: () => { throw new Error('rejected'); },
    audit: { record() {} },
    authorizeRemote: (value) => fixture.authority.authorize(value, fixture.authentication),
    consumeRemote: (value) => fixture.authority.consume(value, fixture.authentication),
    finalizeRemote: (value) => fixture.authority.finalize(value, fixture.authentication),
  });
  const result = await rejected.open({
    projection: {
      projectId: PROJECT,
      registrationId: REGISTRATION,
      registrationRevision: 4,
      routingGeneration: 7,
      authorityNodeId: AUTHORITY,
      platform: 'linux',
      environment: 'wsl2',
    },
    authorityBinding: {
      projectId: PROJECT,
      authorityNodeId: AUTHORITY,
      distribution: 'Ubuntu-22.04',
      remoteProjectRoot: '/project',
      online: true,
      capabilities: [EDITOR_AUTHORITY_CAPABILITY],
    },
    relativePath: 'README.md',
  });
  assert.equal(result.code, 'editor_unavailable');
  assert.equal(fixture.authority.hasActiveWork({ projectId: PROJECT }), false);
});

test('audit evidence contains only bounded identities and digests, never authorization material or paths', () => {
  const fixture = authorityFixture();
  const result = fixture.authority.authorize(request(), fixture.authentication);
  assert.equal(result.status, 'completed');
  const serialized = JSON.stringify(fixture.audit);
  assert.match(serialized, /relativePathDigest/);
  assert.doesNotMatch(serialized, /README\.md|\/project|authorization":"|Code\.exe|--goto|secret|contents/i);
  assert.equal(fixture.audit[0].editorCapability, VSCODE_WSL_OPEN_CAPABILITY);
  assert.equal(EDITOR_CONTROLLER_CAPABILITY, 'editor-controller-v1');
});
