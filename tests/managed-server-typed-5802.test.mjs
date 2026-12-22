import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  _managedServerCommandInternalsForTests,
  approveManagedShellRecord,
  classifyManagedServerInput,
  createManagedServerExecSpec,
  managedServerAuthority,
  managedServerCommandState,
  managedShellApprovalDigest,
  normalizeManagedServerRecord,
} from '../src/managed-server-command.js';
import { registerServerConfigEntry } from '../src/server-config.js';
import {
  _resetServerStateForTests,
  getServerStatuses,
  startServer,
  stopServer,
} from '../src/servers.js';
import {
  __resetRuntimeModeForTests,
  __setRuntimeModeForTests,
} from '../src/runtime-mode.js';

const roots = [];
function root(label) {
  const value = mkdtempSync(join(tmpdir(), `orbit-5802-${label}-`));
  roots.push(value);
  return value;
}
test.after(() => {
  _resetServerStateForTests();
  __resetRuntimeModeForTests();
  for (const target of roots.splice(0)) {
    try { rmSync(target, { recursive: true, force: true }); } catch { /* process cleanup tests assert separately */ }
  }
});

function authority(projectRoot, overrides = {}) {
  return managedServerAuthority(projectRoot, {
    nodeKind: 'desktop',
    ...overrides,
  });
}

function directSpec(projectRoot, executable = process.execPath, args = ['--version'], overrides = {}) {
  return createManagedServerExecSpec({
    executable,
    args,
    cwd: '.',
    authority: authority(projectRoot),
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    ...overrides,
  });
}

test('typed direct records preserve executable and every argv element exactly', () => {
  const projectRoot = root('argv-schema');
  const args = ['', 'snowman-☃', ' two words ', '"quoted"', '$(touch nope)', 'a;b', 'x|y', '*.js'];
  const spec = directSpec(projectRoot, process.execPath, args);
  const record = normalizeManagedServerRecord({ name: 'dev', commandSpec: spec }, {
    projectRoot,
    authority: authority(projectRoot),
    writer: 'rest',
  });
  assert.equal(record.commandSpec.executable, process.execPath);
  assert.deepEqual(record.commandSpec.args, args);
  assert.equal(record.commandMigration.state, 'migrated_exec_active');
});

test('unknown typed schema, mode, and execution fields fail closed', () => {
  const projectRoot = root('unknown-shapes');
  const base = directSpec(projectRoot);
  for (const patch of [
    { schemaVersion: 2 },
    { mode: 'future' },
    { shell: true },
  ]) {
    const record = normalizeManagedServerRecord({ commandSpec: { ...base, ...patch } }, {
      projectRoot,
      authority: authority(projectRoot),
    });
    assert.equal(record.commandMigration.state, 'invalid_disabled');
  }
});

test('trusted package detector provenance migrates only an exact npm template', () => {
  const projectRoot = root('trusted-npm');
  const raw = JSON.stringify({ scripts: { dev: 'vite --host 127.0.0.1' } }, null, 2);
  writeFileSync(join(projectRoot, 'package.json'), raw);
  const input = {
    command: 'npm run dev',
    cwd: '.',
    port: 5173,
    detectorProvenance: {
      version: 1,
      kind: 'package-json-script',
      sourceRelative: 'package.json',
      scriptName: 'dev',
      manifestDigest: createHash('sha256').update(raw).digest('hex'),
      scriptDigest: createHash('sha256').update('vite --host 127.0.0.1').digest('hex'),
    },
  };
  const detectorAuthority = authority(projectRoot, { platform: 'linux', nodeKind: 'native' });
  const classified = classifyManagedServerInput(input, {
    projectRoot,
    authority: detectorAuthority,
    writer: 'detector',
  });
  assert.equal(classified.commandMigration.state, 'migrated_exec_active');
  assert.equal(classified.commandSpec.executable, 'npm');
  assert.deepEqual(classified.commandSpec.args, ['run', 'dev']);
  assert.equal(classified.commandSpec.environment.set.PORT.value, '5173');

  const forged = classifyManagedServerInput({ ...input, command: 'npm run dev && calc' }, {
    projectRoot,
    authority: detectorAuthority,
    writer: 'detector',
  });
  assert.notEqual(forged.commandMigration.state, 'migrated_exec_active');
});

test('ambiguous legacy text is preserved but refused by the typed path', () => {
  const projectRoot = root('ambiguous');
  const classified = classifyManagedServerInput({ command: 'node server.js "two words"' }, {
    projectRoot,
    authority: authority(projectRoot),
    writer: 'rest',
  });
  assert.equal(classified.commandMigration.state, 'edit_required');
  assert.equal(classified.commandMigration.legacy.original, 'node server.js "two words"');
  assert.equal(classified.commandSpec, null);
});

test('shell syntax becomes inactive and never self-approves', () => {
  const projectRoot = root('shell-candidate');
  const classified = classifyManagedServerInput({ command: 'echo hello && echo world' }, {
    projectRoot,
    authority: authority(projectRoot),
    writer: 'rest',
  });
  assert.equal(classified.commandMigration.state, 'shell_confirmation_required');
  assert.equal(classified.commandSpec.mode, 'shell');
  assert.equal(classified.commandSpec.approval.confirmed, false);
});

test('explicit shell approval is digest-bound and material edits invalidate it', () => {
  const projectRoot = root('shell-digest');
  const auth = authority(projectRoot);
  const candidate = normalizeManagedServerRecord({ command: 'echo hello && echo world' }, {
    projectRoot,
    authority: auth,
    writer: 'rest',
  });
  const approved = approveManagedShellRecord(candidate, auth);
  assert.equal(approved.commandSpec.approval.confirmedDigest, managedShellApprovalDigest(approved.commandSpec));
  assert.equal(managedServerCommandState(approved, { projectRoot, authority: auth }).migrationState, 'migrated_exec_active');
  const edited = {
    ...approved,
    commandSpec: { ...approved.commandSpec, command: 'echo edited' },
  };
  const state = managedServerCommandState(edited, { projectRoot, authority: auth });
  assert.equal(state.migrationState, 'shell_confirmation_required');
  assert.equal(state.approvalRequired, true);
});

test('cross-platform shell binding is rejected', () => {
  const projectRoot = root('shell-cross-platform');
  const linuxAuthority = authority(projectRoot, { platform: 'linux', nodeKind: 'native' });
  const spec = {
    schemaVersion: 1,
    mode: 'shell',
    shell: { family: 'cmd', executable: 'cmd.exe' },
    command: 'echo hello',
    cwd: { base: 'project', relative: '.' },
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    owner: { source: 'project-authority', nodeId: linuxAuthority.nodeId, platform: 'linux', nodeKind: 'native' },
    timeout: { milliseconds: 1000, graceMilliseconds: 10 },
    output: { encoding: 'utf8', maxStdoutBytes: 1024, maxStderrBytes: 1024, maxLogBytes: 2048 },
    approval: { label: 'Explicit shell command', confirmed: false, confirmedDigest: null },
  };
  const record = normalizeManagedServerRecord({ commandSpec: spec }, { projectRoot, authority: linuxAuthority });
  assert.equal(record.commandMigration.state, 'invalid_disabled');
});

test('WSL compatibility writes are classified inactive and never executable', () => {
  const projectRoot = root('wsl-legacy');
  __setRuntimeModeForTests({ kind: 'wsl-node', nodeId: '11111111-1111-4111-8111-111111111111' });
  try {
    const fakeAuthority = {
      nodeId: '11111111-1111-4111-8111-111111111111',
      projectRoot,
      platform: 'linux',
      nodeKind: 'wsl',
    };
    const classified = classifyManagedServerInput({ command: 'npm run dev' }, {
      projectRoot,
      authority: fakeAuthority,
      writer: 'mcp',
    });
    assert.equal(classified.commandMigration.state, 'edit_required');
    assert.deepEqual(classified.commandMigration.reasonCodes, ['legacy_write_forbidden_on_wsl']);
  } finally {
    __resetRuntimeModeForTests();
  }
});

test('literal secret-shaped environment values never enter a typed candidate or migration evidence', () => {
  const projectRoot = root('secret-redaction');
  const secret = 'do-not-copy-this-value';
  const classified = classifyManagedServerInput({
    command: 'node server.js',
    env: { API_TOKEN: secret },
  }, { projectRoot, authority: authority(projectRoot), writer: 'rest' });
  assert.equal(classified.commandMigration.state, 'edit_required');
  assert.equal(JSON.stringify(classified).includes(secret), false);
  assert.match(JSON.stringify(classified.commandMigration.reasonCodes), /secret:API_TOKEN/);
});

test('secretRef descriptors remain references and never resolve during migration', () => {
  const projectRoot = root('secret-ref');
  const env = _managedServerCommandInternalsForTests.environmentFromLegacy({
    API_TOKEN: { kind: 'secretRef', service: 'example-token' },
  });
  assert.deepEqual(env.environment.set.API_TOKEN, { kind: 'secretRef', service: 'example-token' });
  assert.equal(JSON.stringify(env).includes('secret-value'), false);
});

test('old-client overwrite invalidates a prior typed command', () => {
  const projectRoot = root('old-client');
  let config = { projects: { demo: { path: projectRoot, servers: [] } } };
  const load = () => structuredClone(config);
  const save = next => { config = structuredClone(next); };
  registerServerConfigEntry('demo', { name: 'dev', commandSpec: directSpec(projectRoot) }, { load, save });
  assert.equal(config.projects.demo.servers[0].commandMigration.state, 'migrated_exec_active');
  registerServerConfigEntry('demo', { name: 'dev', command: 'node server.js', overwrite: true }, { load, save, overwrite: true });
  assert.equal(config.projects.demo.servers[0].commandSpec, null);
  assert.equal(config.projects.demo.servers[0].commandMigration.state, 'edit_required');
});

test('migration is deterministic and idempotent', () => {
  const projectRoot = root('idempotent');
  const options = { projectRoot, authority: authority(projectRoot), writer: 'rest' };
  const first = normalizeManagedServerRecord({ name: 'dev', command: 'node server.js' }, options);
  const second = normalizeManagedServerRecord({ name: 'dev', command: 'node server.js' }, options);
  assert.deepEqual(first, second);
  assert.equal(first.commandMigration.sourceDigest, second.commandMigration.sourceDigest);
});

test('typed managed server executes exact inert argv, becomes ready, and stops its process tree', async () => {
  const projectRoot = root('live-direct');
  const capture = join(projectRoot, 'argv.json');
  const script = join(projectRoot, 'fixture.mjs');
  const port = 31000 + Math.floor(Math.random() * 1000);
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs';",
    "import { createServer } from 'node:net';",
    "writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));",
    "const server=createServer(s=>s.end('ok'));",
    "server.listen(Number(process.env.PORT),'127.0.0.1');",
    "process.on('SIGTERM',()=>server.close(()=>process.exit(0)));",
  ].join('\n'));
  if (process.platform !== 'win32') chmodSync(script, 0o755);
  const auth = authority(projectRoot);
  const exact = [' two words ', '$(touch nope)', 'x;y', 'a|b', '"quoted"'];
  const spec = createManagedServerExecSpec({
    executable: process.execPath,
    args: [script, capture, ...exact],
    cwd: '.',
    authority: auth,
    environment: {
      inherit: 'orbit-safe-v1',
      set: { PORT: { kind: 'literal', value: String(port) } },
      unset: [],
    },
  });
  const config = normalizeManagedServerRecord({
    name: 'dev',
    commandSpec: spec,
    port,
    cwd: '.',
    _projectPath: projectRoot,
  }, { projectRoot, authority: auth, writer: 'rest' });
  const slug = `typed-${process.pid}-${Math.random()}`;
  const result = await startServer(slug, 'dev', config);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.commandMode, 'exec');
  for (let attempt = 0; attempt < 80 && !readFileSafe(capture); attempt++) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), exact);
  for (let attempt = 0; attempt < 80; attempt++) {
    const row = getServerStatuses(slug).find(item => item.name === 'dev');
    if (row?.readiness === 'ready') break;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  const running = getServerStatuses(slug).find(item => item.name === 'dev');
  assert.equal(running.readiness, 'ready');
  assert.equal(running.commandMode, 'exec');
  assert.equal(running.migrationState, 'migrated_exec_active');
  const pid = running.pid;
  assert.equal(stopServer(slug, 'dev').ok, true);
  for (let attempt = 0; attempt < 360 && pidAlive(pid); attempt++) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  assert.equal(pidAlive(pid), false);
});

test('managed-server production path contains no shell:true and has an explicit compatibility boundary', () => {
  const source = readFileSync(new URL('../src/servers.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /shell\s*:\s*true/);
  assert.match(source, /spawnLegacyDesktopCompatibility/);
  assert.match(source, /Legacy command execution is forbidden on a WSL authority node/);
  assert.match(source, /startDirectCommand/);
});

test('all named REST, MCP, dashboard, detector, sandbox, registry and lifecycle boundaries are wired', () => {
  const files = {
    server: readFileSync(new URL('../src/server.js', import.meta.url), 'utf8'),
    tools: readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8'),
    mcp: readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8'),
    dashboard: readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    registry: readFileSync(new URL('../src/dev-server-registry.js', import.meta.url), 'utf8'),
  };
  assert.match(files.server, /POST \/servers\/:project\/config|app\.post\('\/servers\/:project\/config'/);
  assert.match(files.server, /detectProjectServerScripts/);
  assert.match(files.server, /detectorProvenance/);
  assert.match(files.server, /_sandboxPreviewStartCommand/);
  assert.match(files.server, /normalizeManagedServerRecord/);
  assert.match(files.tools, /commandSpec/);
  assert.match(files.mcp, /commandSpec/);
  assert.match(files.dashboard, /detectorProvenance/);
  assert.match(files.registry, /processIdentityMatches/);
  assert.match(files.registry, /commandSpecDigest/);
});

function readFileSafe(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
