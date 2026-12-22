import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-phase7c2-'));
const configDir = join(fixtureRoot, 'config');
const projectRoot = join(fixtureRoot, 'project');
const nodeId = '11111111-1111-4111-8111-111111111111';
const projectId = 'project_22222222-2222-4222-8222-222222222222';
const registrationId = 'registration_33333333-3333-4333-8333-333333333333';
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_NODE_ID = nodeId;
process.env.SIVANTS_NODE_ID = nodeId;

mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
mkdirSync(join(projectRoot, 'scripts'), { recursive: true });

const {
  createManagedServerExecSpec,
  managedServerAuthority,
} = await import('../src/managed-server-command.js');
const {
  createReleaseExecSpec,
  releaseCommandAuthority,
} = await import('../src/modules/release-command.js');
const {
  normalizeReleaseConfig,
} = await import('../src/modules/release-config.js');
const {
  createProjectCommandConfigurationService,
} = await import('../src/project-command-configuration.js');
const {
  loadConfig,
} = await import('../src/config.js');

const managedAuthority = managedServerAuthority(projectRoot, {
  platform: process.platform,
  nodeKind: 'desktop',
  nodeId,
});
const releaseAuthority = releaseCommandAuthority(projectRoot, {
  platform: process.platform,
  nodeKind: 'desktop',
  nodeId,
});

function migration(role, legacy = '') {
  return {
    classifierVersion: 1,
    state: 'migrated_exec_active',
    role,
    sourceField: role,
    sourceDigest: `digest-${role}`,
    legacy: { original: legacy },
    originPlatform: 'linux',
    reasonCodes: ['fixture'],
  };
}

function releaseRecord(role, executable = process.execPath, args = ['--version']) {
  return {
    recordVersion: 1,
    role,
    spec: createReleaseExecSpec({
      executable,
      args,
      authority: releaseAuthority,
      label: `Fixture ${role}`,
    }),
    migration: migration(role),
  };
}

const managedSpec = createManagedServerExecSpec({
  executable: process.execPath,
  args: ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon'],
  environment: {
    inherit: 'orbit-safe-v1',
    set: {
      EMPTY: { kind: 'literal', value: '' },
      SPACE: { kind: 'literal', value: '  ' },
      REF: { kind: 'secretRef', service: 'fixture/service', field: 'token' },
    },
    unset: ['REMOVE_ME'],
  },
  authority: managedAuthority,
  label: 'Fixture managed server',
});

const releaseConfig = normalizeReleaseConfig({
  schemaVersion: 3,
  displayName: 'Phase 7C2 fixture',
  targets: {
    linux: {
      label: 'Linux package',
      platform: 'linux',
      kind: 'zip',
      artifacts: ['dist/*.zip'],
      commandRecords: {
        build: releaseRecord('targetBuild'),
        verify: releaseRecord('targetVerify'),
      },
    },
  },
  commandRecords: {
    verify: releaseRecord('rootVerify'),
    version: releaseRecord('version'),
    releaseNotes: releaseRecord('releaseNotes'),
  },
  publish: { provider: 'github', repo: 'owner/repo', draft: true },
}, {
  projectRoot,
  projectSlug: 'fixture',
  projectMeta: {},
  authority: releaseAuthority,
}).config;
writeFileSync(join(projectRoot, 'orbit-release.json'), `${JSON.stringify(releaseConfig, null, 2)}\n`);

const config = {
  projectsRoot: fixtureRoot,
  projects: {
    fixture: {
      path: projectRoot,
      servers: [
        {
          name: 'web',
          port: 3000,
          cwd: '.',
          managedServerRecordVersion: 1,
          commandSpec: managedSpec,
          commandMigration: {
            classifierVersion: 1,
            state: 'migrated_exec_active',
            sourceField: 'commandSpec',
            sourceDigest: 'fixture-managed',
            legacy: { original: '' },
            originPlatform: 'windows',
            reasonCodes: ['fixture'],
          },
        },
        {
          name: 'legacy',
          port: null,
          cwd: '.',
          managedServerRecordVersion: 1,
          commandSpec: null,
          commandMigration: {
            classifierVersion: 1,
            state: 'edit_required',
            sourceField: 'command',
            sourceDigest: 'fixture-legacy',
            legacy: { original: 'printf "%s" "$VALUE" | sed "s/x/y/"' },
            originPlatform: 'windows',
            reasonCodes: ['fixture'],
          },
        },
      ],
      projectOperationGenerations: {
        managedCommands: { web: 1, legacy: 1 },
        releaseCommands: {},
      },
      authority: {
        schemaVersion: 1,
        projectId,
        registrationId,
        displayName: 'Fixture',
        slug: 'fixture',
        authorityNodeId: nodeId,
        canonicalPath: projectRoot,
        availability: 'available',
        capabilities: ['managed-server-command-editor-v1', 'release-command-editor-v1'],
        registrationRevision: 1,
        commandBindingRevision: 1,
        routing: {
          version: 1,
          generation: 1,
          state: 'active',
          committedAuthorityNodeId: nodeId,
        },
      },
    },
  },
  settings: {},
};
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config, null, 2));

const authority = {
  projectId,
  registrationId,
  registrationRevision: 1,
  authorityNodeId: nodeId,
  slug: 'fixture',
  canonicalPath: projectRoot,
  project: config.projects.fixture,
};
const service = createProjectCommandConfigurationService({ liveConfig: config });

function directRecord(patch = {}) {
  return {
    editorVersion: 1,
    mode: 'exec',
    executable: process.execPath,
    args: ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon'],
    relativeCwd: '.',
    environment: {
      set: [
        { name: 'EMPTY', kind: 'literal', value: '' },
        { name: 'SPACE', kind: 'literal', value: '  ' },
        { name: 'REF', kind: 'secretRef', service: 'fixture/service', field: 'token' },
      ],
      unset: ['REMOVE_ME'],
    },
    timeoutMilliseconds: 12_345,
    graceMilliseconds: 321,
    output: {
      maxStdoutBytes: 4_096,
      maxStderrBytes: 8_192,
      maxLogBytes: 16_384,
    },
    ...patch,
  };
}

test('authority reads every managed server and all five release roles without local paths or secret values', async () => {
  const managed = await service.managedRead(authority, { serverName: '*' });
  assert.equal(managed.data.records.length, 2);
  assert.deepEqual(managed.data.records[0].commandRecord.args, ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon']);
  assert.deepEqual(managed.data.records[0].commandRecord.environment.set.REF, {
    kind: 'secretRef',
    service: 'fixture/service',
    field: 'token',
  });
  const release = await service.releaseRead(authority, { role: { scope: 'all' } });
  assert.equal(release.data.records.length, 5);
  assert.deepEqual(release.data.records.map((entry) => entry.role.name), [
    'build', 'verify', 'verify', 'version', 'releaseNotes',
  ]);
  const serialized = JSON.stringify({ managed, release });
  assert.doesNotMatch(serialized, /credential-value|\\\\wsl/);
  assert.doesNotMatch(serialized, new RegExp(projectRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('direct managed writes preserve exact argv and typed environment entries after a fresh authority read', async () => {
  const write = await service.managedWrite(authority, {
    serverName: 'web',
    commandRecord: directRecord(),
    approvalAction: null,
    expectedGeneration: 1,
  });
  assert.equal(write.data.generation, 2);
  const read = await service.managedRead(authority, { serverName: 'web' });
  assert.deepEqual(read.data.commandRecord.args, ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon']);
  assert.equal(read.data.commandRecord.environment.set.EMPTY.value, '');
  assert.equal(read.data.commandRecord.environment.set.SPACE.value, '  ');
  assert.deepEqual(read.data.commandRecord.environment.unset, ['REMOVE_ME']);
  const saved = loadConfig().projects.fixture.servers.find((entry) => entry.name === 'web');
  assert.deepEqual(saved.commandSpec.args, read.data.commandRecord.args);
  const live = config.projects.fixture.servers.find((entry) => entry.name === 'web');
  assert.deepEqual(live.commandSpec.args, read.data.commandRecord.args);
});

test('literal credential-shaped environment values fail while secure references cross without values', async () => {
  const rejected = await service.managedWrite(authority, {
    serverName: 'web',
    commandRecord: directRecord({
      environment: { set: [{ name: 'API_TOKEN', kind: 'literal', value: 'secret-material' }], unset: [] },
    }),
    approvalAction: null,
    expectedGeneration: 2,
  });
  assert.equal(rejected.code, 'command_validation_failed');
  const accepted = await service.managedWrite(authority, {
    serverName: 'web',
    commandRecord: directRecord({
      environment: { set: [{ name: 'API_TOKEN', kind: 'secretRef', service: 'fixture/api' }], unset: [] },
    }),
    approvalAction: null,
    expectedGeneration: 2,
  });
  assert.equal(accepted.data.generation, 3);
  assert.deepEqual(accepted.data.record.commandRecord.environment.set.API_TOKEN, {
    kind: 'secretRef',
    service: 'fixture/api',
  });
});

test('generation conflicts preserve the last authority record', async () => {
  const before = await service.managedRead(authority, { serverName: 'web' });
  const conflict = await service.managedWrite(authority, {
    serverName: 'web',
    commandRecord: directRecord({ args: ['must-not-land'] }),
    approvalAction: null,
    expectedGeneration: 1,
  });
  assert.equal(conflict.code, 'generation_conflict');
  const after = await service.managedRead(authority, { serverName: 'web' });
  assert.deepEqual(after.data.commandRecord.args, before.data.commandRecord.args);
});

test('shell retention and approval are separate and the authority confirmation is one-use', async () => {
  const retained = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: {
      editorVersion: 1,
      mode: 'retain-shell',
      shellFamily: 'powershell',
      sourceDigest: 'fixture-legacy',
    },
    approvalAction: null,
    expectedGeneration: 1,
  });
  assert.equal(retained.data.record.migrationStatus, 'shell_confirmation_required');
  assert.match(retained.data.importantActionToken, /^approval:/);
  const combined = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: directRecord(),
    approvalAction: { action: 'approve_shell', importantActionToken: retained.data.importantActionToken },
    expectedGeneration: 2,
  });
  assert.equal(combined.code, 'protocol_incompatible');
  const approved = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: null,
    approvalAction: { action: 'approve_shell', importantActionToken: retained.data.importantActionToken },
    expectedGeneration: 2,
  });
  assert.equal(approved.data.record.migrationStatus, 'migrated_exec_active');
  const replay = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: null,
    approvalAction: { action: 'approve_shell', importantActionToken: retained.data.importantActionToken },
    expectedGeneration: 3,
  });
  assert.equal(replay.code, 'command_approval_required');
});

test('a material edit invalidates a pending shell confirmation', async () => {
  const current = await service.managedRead(authority, { serverName: 'legacy' });
  const retained = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: {
      editorVersion: 1,
      mode: 'retain-shell',
      shellFamily: 'powershell',
      sourceDigest: current.data.preservedLegacy.sourceDigest,
    },
    approvalAction: null,
    expectedGeneration: 3,
  });
  assert.ok(retained.data, JSON.stringify(retained));
  assert.equal(retained.data.generation, 4);
  const edited = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: directRecord({ args: ['edited'] }),
    approvalAction: null,
    expectedGeneration: 4,
  });
  assert.ok(edited.data, JSON.stringify(edited));
  assert.equal(edited.data.generation, 5);
  const stale = await service.managedWrite(authority, {
    serverName: 'legacy',
    commandRecord: null,
    approvalAction: { action: 'approve_shell', importantActionToken: retained.data.importantActionToken },
    expectedGeneration: 5,
  });
  assert.equal(stale.code, 'command_approval_required');
});

test('all five release roles accept generation-checked direct records and freshly re-read exact argv', async () => {
  const listed = await service.releaseRead(authority, { role: { scope: 'all' } });
  for (const [index, record] of listed.data.records.entries()) {
    const result = await service.releaseWrite(authority, {
      role: record.role,
      commandRecord: directRecord({ args: ['', ` role ${index} `, '✓', '"x"', 'a&&b'] }),
      approvalAction: null,
      expectedGeneration: record.generation,
    });
    assert.equal(result.data.generation, record.generation + 1);
    const reread = await service.releaseRead(authority, { role: record.role });
    assert.deepEqual(reread.data.commandRecord.args, ['', ` role ${index} `, '✓', '"x"', 'a&&b']);
  }
  const persisted = JSON.parse(readFileSync(join(projectRoot, 'orbit-release.json'), 'utf8'));
  assert.deepEqual(persisted.targets.linux.commandRecords.build.spec.args, ['', ' role 0 ', '✓', '"x"', 'a&&b']);
  assert.deepEqual(persisted.commandRecords.releaseNotes.spec.args, ['', ' role 4 ', '✓', '"x"', 'a&&b']);
});

test('production managed-server adapter executes from the resolver-supplied authority root', async () => {
  const capturePath = join(projectRoot, 'authority-cwd.json');
  const windows = process.platform === 'win32';
  const captureScript = join(projectRoot, 'scripts', windows ? 'capture-authority-cwd.ps1' : 'capture-authority-cwd.mjs');
  writeFileSync(captureScript, windows
    ? [
        "@{ cwd = (Get-Location).Path } | ConvertTo-Json -Compress | Set-Content -LiteralPath 'authority-cwd.json'",
        'while ($true) { Start-Sleep -Milliseconds 1000 }',
        '',
      ].join('\n')
    : [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync('authority-cwd.json', JSON.stringify({ cwd: process.cwd() }));",
        'setInterval(() => {}, 1_000);',
        '',
      ].join('\n'));
  const executable = windows
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : process.execPath;
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-File', 'scripts/capture-authority-cwd.ps1']
    : ['scripts/capture-authority-cwd.mjs'];

  const currentConfig = loadConfig();
  const web = currentConfig.projects.fixture.servers.find(server => server.name === 'web');
  web.port = null;
  web.commandSpec = createManagedServerExecSpec({
    executable,
    args,
    authority: managedAuthority,
    label: 'Authority cwd fixture',
  });
  web.commandMigration = migration('managed-server', '');
  currentConfig.projects.fixture.projectOperationGenerations ||= {};
  currentConfig.projects.fixture.projectOperationGenerations.servers = { web: 1 };
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(currentConfig, null, 2));

  const { createOrbitProjectOperationDependencies } = await import('../src/project-operation-production.js');
  const dependencies = createOrbitProjectOperationDependencies({
    config: currentConfig,
    activeCodeProcesses: new Map(),
    safePath: (root, relativePath) => join(root, relativePath),
    gitExec: async () => ({ stdout: '', stderr: '' }),
    findServerConfig: (slug, name) => loadConfig().projects?.[slug]?.servers?.find(server => server.name === name),
    spawnAgent: async () => ({ code: 0 }),
    killProcessTree: () => {},
    queueUpdateStatus: () => {},
    getDb: () => ({ prepare: () => ({ get: () => null }) }),
    getLocalNodeName: () => 'fixture',
    log: () => {},
  });
  const started = await dependencies.server.start(authority, {
    serverName: 'web',
    expectedGeneration: 1,
  });
  assert.ok(started.data, JSON.stringify(started));
  assert.equal(started.data.status, 'running', JSON.stringify(started));

  try {
    for (let attempt = 0; attempt < 200 && !existsSync(capturePath); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(existsSync(capturePath), 'managed server did not write its authority cwd capture');
    assert.deepEqual(JSON.parse(readFileSync(capturePath, 'utf8')), { cwd: projectRoot });
  } finally {
    const stopped = await dependencies.server.stop(authority, {
      serverName: 'web',
      expectedGeneration: started.resource.generation,
    });
    assert.equal(stopped.data.status, 'stopped', JSON.stringify(stopped));
    await new Promise(resolve => setTimeout(resolve, 6_000));
  }
});

test('real createApp executor reaches managed and release adapters through the production envelope boundary', async () => {
  const completed = async () => ({ data: { ok: true } });
  const productionDependencies = {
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
    managedCommand: {
      generation: service.managedGeneration,
      read: service.managedRead,
      write: service.managedWrite,
    },
    releaseCommand: {
      generation: service.releaseGeneration,
      read: service.releaseRead,
      write: service.releaseWrite,
    },
  };
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const { createApp } = await import('../src/server.js');
  const {
    createProjectOperationEnvelopeV1,
  } = await import('../src/project-operation-routing.js');
  const {
    PROJECT_OPERATION_CAPABILITIES,
  } = await import('../src/project-operation-types.js');
  const app = await createApp(config, {
    projectOperationDependencies: productionDependencies,
    projectOperationLocalAuthority: {
      authorityNodeId: nodeId,
      platform: process.platform,
      environment: 'desktop',
      nodeKind: 'desktop',
    },
  });
  for (const [index, [operationType, payload]] of [
    ['managed-command.read', { serverName: '*' }],
    ['release-command.read', { role: { scope: 'all' } }],
  ].entries()) {
    const result = await app.locals.projectOperationExecutor.execute(createProjectOperationEnvelopeV1({
      requestId: `phase7c2-create-app-${index}`,
      idempotencyId: `phase7c2-create-app-read-${index}`,
      projectId,
      registrationId,
      expectedRegistrationRevision: 1,
      expectedRoutingGeneration: 1,
      intendedAuthorityNodeId: nodeId,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload,
    }), {
      authenticated: true,
      authenticatedRequesterNodeId: nodeId,
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.ok(result.data.records.length >= (operationType.startsWith('managed') ? 2 : 5));
  }

  const managed = await service.managedRead(authority, { serverName: 'web' });
  const writeResult = await app.locals.projectOperationExecutor.execute(createProjectOperationEnvelopeV1({
    requestId: 'phase7c2-create-app-write',
    idempotencyId: 'phase7c2-create-app-write-mutation',
    projectId,
    registrationId,
    expectedRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    intendedAuthorityNodeId: nodeId,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['managed-command.write'],
    operationType: 'managed-command.write',
    payload: {
      serverName: 'web',
      commandRecord: directRecord({ args: ['', ' fresh write '] }),
      approvalAction: null,
      expectedGeneration: managed.data.generation,
    },
  }), {
    authenticated: true,
    authenticatedRequesterNodeId: nodeId,
  });
  assert.equal(writeResult.status, 'completed', JSON.stringify(writeResult));
  assert.deepEqual(writeResult.data.record.commandRecord.args, ['', ' fresh write ']);
});

test.after(async () => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(fixtureRoot, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) throw error;
      if (attempt === 9) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
});

test('worktree verify reads, updates and clears the declared flow test independently of release verify', async () => {
  const role = { scope: 'worktree', name: 'verify' };
  const read = async () => (await service.releaseRead(authority, { role })).data.records[0];
  const current = await read();
  const commandRecord = directRecord({ executable: 'npm', args: ['run', 'test:e2e'], environment: {} });
  const edit = { role, expectedGeneration: current.generation, commandRecord };
  const saved = await service.releaseWrite(authority, edit);
  assert.equal(saved.data?.generation, current.generation + 1, JSON.stringify(saved));
  assert.equal((await service.releaseWrite(authority, edit)).code, 'generation_conflict');
  const fresh = await read();
  assert.deepEqual(fresh.commandRecord.args, commandRecord.args);
  assert.equal(fresh.commandRecord.timeout.milliseconds, commandRecord.timeoutMilliseconds);
  const disabled = await service.releaseWrite(authority, { role, expectedGeneration: fresh.generation,
    commandRecord: { editorVersion: 1, mode: 'disabled' } });
  assert.ok(disabled.data, JSON.stringify(disabled));
  assert.equal((await read()).commandRecord, null);
});
