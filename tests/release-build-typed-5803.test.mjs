import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  approveReleaseShellRecord,
  classifyReleaseCommand,
  createReleaseExecSpec,
  releaseCommandAuthority,
  releaseCommandState,
} from '../src/modules/release-command.js';
import {
  readReleaseConfig,
  RELEASE_SCHEMA_VERSION,
  normalizeReleaseConfig,
  writeReleaseConfig,
} from '../src/modules/release-config.js';
import {
  cancelReleaseBuild,
  resolveArtifacts,
  runReleaseCommand,
  startReleaseBuild,
} from '../src/modules/build-runner.js';
import {
  BuildSnapshotTooLargeError,
  captureBuildSourceSnapshotForTests,
} from '../src/modules/build-source-snapshot.js';
import { clearDirectCommandIdempotencyForTests } from '../src/direct-command-engine.js';

const roots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-release-5803-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  return root;
}

function captureLiveSnapshotForTest({ projectRoot }) {
  return Promise.resolve(captureBuildSourceSnapshotForTests(projectRoot));
}

test.afterEach(() => {
  clearDirectCommandIdempotencyForTests();
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function directRecord(root, role, args, authority = releaseCommandAuthority(root), patch = {}) {
  const legacy = `display-only:${role}`;
  return {
    recordVersion: 1,
    role,
    spec: createReleaseExecSpec({
      executable: 'node',
      args,
      authority,
      label: `5803 ${role}`,
      timeoutMilliseconds: patch.timeoutMilliseconds || 10_000,
      environment: patch.environment || { inherit: 'orbit-safe-v1', set: {}, unset: [] },
      ...(patch.cwd ? { cwd: patch.cwd } : {}),
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: 'display-only',
      legacy: { original: legacy },
      originPlatform: authority.platform,
      reasonCodes: ['typed_write'],
    },
  };
}

test('all five release roles expose typed structured state independently of legacy display strings', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  for (const role of ['targetBuild', 'targetVerify', 'rootVerify', 'version', 'releaseNotes']) {
    const commandRecord = directRecord(root, role, ['--version'], authority);
    const state = releaseCommandState(commandRecord, authority);
    assert.equal(state.role, role);
    assert.equal(state.mode, 'exec');
    assert.equal(state.executable, true);
    assert.equal(state.command.executable, 'node');
    assert.deepEqual(state.command.args, ['--version']);
    assert.equal(state.approvalRequired, false);
    assert.equal(state.authorityNodeId, authority.nodeId);
  }
});

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

test('trusted detector provenance alone can activate an exact package script', () => {
  const root = fixture();
  const raw = `${JSON.stringify({ scripts: { build: 'node scripts/build.mjs' } }, null, 2)}\n`;
  writeFileSync(join(root, 'package.json'), raw, 'utf8');
  const authority = releaseCommandAuthority(root, { platform: 'linux', nodeKind: 'native', nodeId: 'linux-fixture' });
  const migrated = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run build',
    detectorProvenance: {
      version: 1,
      kind: 'package-json-script',
      sourceRelative: 'package.json',
      scriptName: 'build',
      manifestDigest: hash(raw),
      scriptDigest: hash('node scripts/build.mjs'),
    },
    projectRoot: root,
    authority,
    sourceField: 'targets.linux.buildCommand',
    writer: 'detector',
  });
  assert.equal(migrated.migration.state, 'migrated_exec_active');
  assert.equal(migrated.spec.executable, 'npm');
  assert.deepEqual(migrated.spec.args, ['run', 'build']);

  // Without detector provenance the command is still activated, because the script is present in
  // this project's package.json and npm reads that same manifest at run time — the digest chain
  // never constrained what executes. What still bounds the command is the manifest itself.
  const withoutProvenance = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run build',
    projectRoot: root,
    authority,
    sourceField: 'targets.linux.buildCommand',
    writer: 'detector',
  });
  assert.equal(withoutProvenance.migration.state, 'migrated_exec_active');
  assert.deepEqual(withoutProvenance.spec.args, ['run', 'build']);

  const copiedFromAnotherProject = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run package:desktop',
    projectRoot: root,
    authority,
    sourceField: 'targets.linux.buildCommand',
    writer: 'detector',
  });
  assert.equal(copiedFromAnotherProject.migration.state, 'edit_required');
  assert.equal(copiedFromAnotherProject.spec, null);
});

test('literal secrets are rejected while secret references resolve only during execution and redact across chunks', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const helper = join(root, 'scripts', 'secret.mjs');
  writeFileSync(helper, "const s=process.env.BUILD_TOKEN;process.stdout.write(s.slice(0,4));setTimeout(()=>process.stdout.write(s.slice(4)),5)\n", 'utf8');
  const bad = directRecord(root, 'targetBuild', [helper, '--token=literal'], authority);
  assert.equal(releaseCommandState(bad, authority).executable, false);

  const secretRecord = directRecord(root, 'targetBuild', [helper], authority, {
    environment: {
      inherit: 'orbit-safe-v1',
      set: { BUILD_TOKEN: { kind: 'secretRef', service: 'temporary-build-token' } },
      unset: [],
    },
  });
  const secret = 'chunk-boundary-secret';
  const log = [];
  const audit = [];
  const result = await runReleaseCommand(secretRecord, {
    authority,
    timeoutMs: 10_000,
    logStream: { write: value => log.push(String(value)) },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:secret-redaction',
    getSecretFn: service => service === 'temporary-build-token' ? secret : null,
    audit: event => audit.push(event),
  });
  assert.equal(result.typedResult.outcome, 'completed');
  assert.doesNotMatch(result.stdout, new RegExp(secret));
  assert.doesNotMatch(log.join(''), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(audit), new RegExp(secret));
  assert.match(result.stdout, /REDACTED/);
});

test('release execution rejects cwd traversal before spawn', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const commandRecord = directRecord(root, 'targetBuild', ['--version'], authority, { cwd: '../' });
  const result = await runReleaseCommand(commandRecord, {
    authority,
    timeoutMs: 1000,
    logStream: { write() {} },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:unsafe-cwd',
  });
  assert.equal(result.typedResult.outcome, 'unsafe_cwd');
  assert.equal(result.typedResult.started, false);
});

test('typed artifact placeholder expands to one argv value and the verifier receives the same path in env', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const artifact = join(root, 'native output', 'HereForIt.ipa');
  const capture = join(root, 'artifact-capture.json');
  mkdirSync(join(root, 'native output'), { recursive: true });
  writeFileSync(artifact, 'ipa', 'utf8');
  writeFileSync(join(root, 'scripts', 'verify-ios-health-privacy.cjs'), `
const { writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env.ORBIT_ARTIFACT_PATH }));
`, 'utf8');
  const record = classifyReleaseCommand({
    role: 'targetVerify',
    legacyValue: 'node scripts/verify-ios-health-privacy.cjs --ipa "$ORBIT_ARTIFACT_PATH"',
    projectRoot: root,
    authority,
    sourceField: 'targets.ios-testflight.verifyCommand',
  });
  const result = await runReleaseCommand(record, {
    authority,
    timeoutMs: 10_000,
    logStream: { write() {} },
    label: 'targetVerify',
    project: 'fixture',
    requestKey: '6488:typed-artifact-path',
    environment: { ORBIT_ARTIFACT_PATH: artifact },
  });
  assert.equal(result.typedResult.outcome, 'completed');
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), {
    argv: ['--ipa', artifact],
    env: artifact,
  });
});

test('unknown release schema and record-controlled PATH fail closed', () => {
  const root = fixture();
  const invalidSchema = normalizeReleaseConfig({
    schemaVersion: 99,
    displayName: 'Invalid',
    targets: {
      bad: {
        label: 'Bad',
        platform: 'win',
        buildCommand: 'node build.mjs',
        artifacts: ['dist/out'],
        kind: 'zip',
      },
    },
  }, { projectRoot: root });
  assert.equal(invalidSchema.enabled, false);
  assert.match(invalidSchema.details.join(' '), /schemaVersion/);

  const authority = releaseCommandAuthority(root);
  assert.throws(() => directRecord(root, 'targetBuild', ['--version'], authority, {
    environment: {
      inherit: 'orbit-safe-v1',
      set: { PATH: { kind: 'literal', value: root } },
      unset: [],
    },
  }), /typed command is invalid/i);
});

test('WSL classification refuses every legacy build value even when it resembles a package script', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root, { platform: 'linux', nodeKind: 'wsl', nodeId: 'wsl-fixture' });
  const result = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run build',
    projectRoot: root,
    authority,
    sourceField: 'targets.linux.buildCommand',
    writer: 'api-compatibility',
  });
  assert.equal(result.spec, null);
  assert.equal(result.migration.state, 'edit_required');
  assert.deepEqual(result.migration.reasonCodes, ['legacy_write_forbidden_on_wsl']);
});

test('missing secret reference fails as a typed secret error that names the env var and vault service', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const record = directRecord(root, 'targetBuild', ['--version'], authority, {
    environment: {
      inherit: 'orbit-safe-v1',
      set: { BUILD_TOKEN: { kind: 'secretRef', service: 'locked-service' } },
      unset: [],
    },
  });
  const log = [];
  const result = await runReleaseCommand(record, {
    authority,
    timeoutMs: 1000,
    logStream: { write: value => log.push(String(value)) },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:missing-secret',
    getSecretFn: () => null,
  });
  assert.equal(result.typedResult.outcome, 'secret_unavailable');
  // The vault service name is a config identifier, not secret material — naming it in
  // the failure is what lets an operator find the missing vault entry without reading
  // direct-command-engine.js. Only the resolved secret VALUE must never appear (there
  // is none here, since resolution never succeeded).
  assert.match(result.error, /BUILD_TOKEN/);
  assert.match(result.error, /locked-service/);
  assert.match(log.join(''), /BUILD_TOKEN/);
  assert.match(log.join(''), /locked-service/);
});

test('signing secrets that DO resolve from the vault still inject into the build environment (PROMPT #5951)', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const helper = join(root, 'scripts', 'signing-echo.mjs');
  writeFileSync(helper, 'process.stdout.write(process.env.AZURE_CLIENT_ID || "")\n', 'utf8');
  const record = directRecord(root, 'targetBuild', [helper], authority, {
    environment: {
      inherit: 'orbit-safe-v1',
      set: { AZURE_CLIENT_ID: { kind: 'secretRef', service: 'azure_client_id', optional: true } },
      unset: [],
    },
  });
  const result = await runReleaseCommand(record, {
    authority,
    timeoutMs: 10_000,
    logStream: { write() {} },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:optional-resolvable-secret',
    getSecretFn: service => (service === 'azure_client_id' ? 'resolved-azure-secret' : null),
  });
  assert.equal(result.typedResult.outcome, 'completed');
  assert.deepEqual(result.typedResult.droppedSecrets, []);
  assert.match(result.stdout, /REDACTED/);
});

test('a signing block pointing at a nonexistent vault service degrades to unsigned instead of failing the build (PROMPT #5951)', async () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const data = lifecycleFixture(root, authority);
  data.config.signing = {
    [data.target.platform]: { env: { APPLE_API_KEY: 'missing-apple-vault-service' } },
  };
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-signing-5951',
      projectRoot: root,
      target: 'fixture',
      config: data.config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: captureLiveSnapshotForTest,
      getActiveMobileBuildFn: () => null,
      getSecretFn: () => null,
    });
    assert.equal(started.ok, true);
    const row = await waitForBuild(db, started.buildId);
    // Before PROMPT #5951 the targetBuild role died before spawn with
    // outcome=secret_unavailable and zero electron-builder output, which
    // failed the whole build — the regression this test reproduces.
    assert.equal(row.status, 'succeeded');
    const logContent = started.logPath && existsSync(started.logPath) ? readFileSync(started.logPath, 'utf8') : '';
    assert.match(logContent, /APPLE_API_KEY/);
    assert.match(logContent, /missing-apple-vault-service/);
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
    if (row.release_notes_path && existsSync(row.release_notes_path)) unlinkSync(row.release_notes_path);
  } finally {
    db.close();
  }
});

test('repeated idempotency identity launches one command and timeout has one typed owner', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const marker = join(root, 'launches.txt');
  const helper = join(root, 'scripts', 'timeout.mjs');
  writeFileSync(helper, `
import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], 'launch\\n');
setInterval(()=>{},1000);
`, 'utf8');
  const record = directRecord(root, 'targetBuild', [helper, marker], authority, { timeoutMilliseconds: 200 });
  const options = {
    authority,
    timeoutMs: 200,
    logStream: { write() {} },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:idempotent-timeout',
  };
  const [first, second] = await Promise.all([
    runReleaseCommand(record, options),
    runReleaseCommand(record, options),
  ]);
  assert.equal(first.typedResult.executionId, second.typedResult.executionId);
  assert.equal(first.typedResult.timedOut, true);
  assert.ok(['timed_out', 'killed_after_grace'].includes(first.typedResult.outcome));
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split(/\r?\n/), ['launch']);
});

test('approved shell records execute only through the native interpreter and stale edits remain inactive', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const legacy = authority.platform === 'windows'
    ? 'Write-Output shell-ok; Write-Output shell-done'
    : 'printf shell-ok; printf shell-done';
  const candidate = classifyReleaseCommand({
    role: 'releaseNotes',
    legacyValue: legacy,
    projectRoot: root,
    authority,
    sourceField: 'releaseNotesCommand',
  });
  const approved = approveReleaseShellRecord(candidate, authority);
  const result = await runReleaseCommand(approved, {
    authority,
    timeoutMs: 10_000,
    logStream: { write() {} },
    label: 'releaseNotes',
    project: 'fixture',
    requestKey: '5803:approved-shell',
  });
  assert.equal(result.typedResult.outcome, 'completed');
  assert.match(result.stdout, /shell-ok/);
  const stale = { ...approved, spec: { ...approved.spec, command: `${approved.spec.command} ` } };
  assert.equal(releaseCommandState(stale, authority).approvalRequired, true);
});

async function memoryBuildDb() {
  const rows = new Map();
  return {
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM builds WHERE id')) {
        return { get(id) { return rows.has(Number(id)) ? { 1: 1 } : undefined; } };
      }
      if (normalized.startsWith('INSERT INTO builds')) {
        return {
          run(row) {
            rows.set(Number(row.id), {
              ...row,
              version: null,
              finished_at: null,
              status: 'running',
              artifact_manifest: '[]',
              verify_result: null,
              verify_output: null,
              release_notes_path: null,
              publish_state: 'none',
              publish_url: null,
              upload_outcome: null,
              upload_message: null,
              process_pid: null,
              process_started_at: null,
              typed_result: null,
              execution_id: null,
              request_key: null,
              command_role: null,
            });
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith('UPDATE builds SET')) {
        return {
          run(values) {
            const current = rows.get(Number(values.id));
            if (!current) return { changes: 0 };
            rows.set(Number(values.id), { ...current, ...values });
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith('SELECT * FROM builds WHERE id') || normalized.startsWith('SELECT *, CAST(id AS TEXT) AS id FROM builds WHERE id')) {
        return { get(id) { return rows.get(Number(id)); } };
      }
      if (normalized.startsWith('SELECT legacy_build_id FROM self_builds') || normalized.startsWith('SELECT build_id FROM self_builds')) {
        return { get() { return undefined; } };
      }
      throw new Error(`Unexpected fake DB statement: ${normalized}`);
    },
    close() {},
  };
}

function lifecycleFixture(root, authority, { failRoot = false, longBuild = false } = {}) {
  const helper = join(root, 'scripts', 'lifecycle.mjs');
  writeFileSync(helper, `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [step, order, artifact] = process.argv.slice(2);
appendFileSync(order, step + '\\n');
if (step === 'rootVerify' && ${failRoot ? 'true' : 'false'}) process.exit(9);
if (step === 'targetBuild') {
  ${longBuild ? "setInterval(()=>{},1000);" : "mkdirSync(dirname(artifact), { recursive: true }); writeFileSync(artifact, 'artifact');"}
}
if (step === 'targetVerify' && !existsSync(artifact)) process.exit(7);
if (step === 'version') process.stdout.write('1.2.3\\n');
if (step === 'releaseNotes') process.stdout.write('release notes\\n');
`, 'utf8');
  const order = join(root, 'order.txt');
  const artifact = join(root, 'dist', 'artifact.txt');
  const role = name => directRecord(root, name, [helper, name, order, artifact], authority);
  const target = {
    label: 'Fixture',
    platform: process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux',
    artifacts: ['dist/artifact.txt'],
    kind: 'zip',
    commandRecords: {
      build: role('targetBuild'),
      verify: role('targetVerify'),
    },
  };
  const config = {
    displayName: 'Fixture',
    targets: { fixture: target },
    commandRecords: {
      verify: role('rootVerify'),
      version: role('version'),
      releaseNotes: role('releaseNotes'),
    },
    publish: null,
  };
  return { target, config, order, artifact };
}

async function waitForBuild(db, buildId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId);
    if (row?.status && row.status !== 'running' && row.status !== 'preparing') return row;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error('build did not reach a terminal state');
}

test('snapshot size guard becomes a readable failed build instead of a process failure', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const data = lifecycleFixture(root, authority);
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-size-cap-6830',
      projectRoot: root,
      target: 'fixture',
      config: data.config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: async () => {
        throw new BuildSnapshotTooLargeError({
          rawBytes: 2048,
          projectedBase64Bytes: 2732,
          capBytes: 1024,
          largestDirectories: [{ name: '.claude', bytes: 2048 }],
        });
      },
      getActiveMobileBuildFn: () => null,
    });
    assert.equal(started.ok, true);
    const row = await waitForBuild(db, started.buildId);
    assert.equal(row.status, 'failed');
    const logContent = readFileSync(started.logPath, 'utf8');
    assert.match(logContent, /\[dispatch-error\] Build snapshot too large:/);
    assert.match(logContent, /Largest: \.claude/);
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
  } finally {
    db.close();
  }
});

test('full typed lifecycle runs root, build, target verification, version, and notes in order', async () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const data = lifecycleFixture(root, authority);
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-5803',
      projectRoot: root,
      target: 'fixture',
      config: data.config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: captureLiveSnapshotForTest,
      getActiveMobileBuildFn: () => null,
    });
    assert.equal(started.ok, true);
    const row = await waitForBuild(db, started.buildId);
    assert.equal(row.status, 'succeeded');
    assert.equal(row.verify_result, 'passed');
    assert.equal(row.version, '1.2.3');
    assert.equal(existsSync(data.order), false, 'snapshot commands must not write through absolute source-tree arguments');
    const lifecycleLog = readFileSync(started.logPath, 'utf8');
    const roles = ['rootVerify', 'targetBuild', 'targetVerify', 'version', 'releaseNotes'];
    assert.equal(roles.every((role, index) => lifecycleLog.indexOf(`role=${role}`) > (index ? lifecycleLog.indexOf(`role=${roles[index - 1]}`) : -1)), true);
    assert.equal(JSON.parse(row.artifact_manifest).length, 1);
    await started.promise;
    const retainedArtifact = JSON.parse(db.prepare('SELECT * FROM builds WHERE id = ?').get(started.buildId).artifact_manifest)[0];
    assert.equal(existsSync(retainedArtifact.path), true, 'desktop artifact must survive completed snapshot cleanup');
    assert.match(lifecycleLog, /Snapshot artifacts retained and checksums verified/);
    assert.equal(JSON.parse(row.typed_result).outcome, 'completed');
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
    if (row.release_notes_path && existsSync(row.release_notes_path)) unlinkSync(row.release_notes_path);
  } finally {
    db.close();
  }
});

test('a failed prerequisite suppresses every dependent build role', async () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const data = lifecycleFixture(root, authority, { failRoot: true });
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-fail-5803',
      projectRoot: root,
      target: 'fixture',
      config: data.config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: captureLiveSnapshotForTest,
      getActiveMobileBuildFn: () => null,
    });
    assert.equal(started.ok, true);
    const row = await waitForBuild(db, started.buildId);
    assert.equal(row.status, 'failed-verify');
    assert.equal(existsSync(data.order), false, 'failed snapshot verification must not mutate the live source tree');
    const failureLog = readFileSync(started.logPath, 'utf8');
    assert.match(failureLog, /role=rootVerify/);
    assert.doesNotMatch(failureLog, /role=targetBuild/);
    assert.equal(existsSync(data.artifact), false);
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
  } finally {
    db.close();
  }
});

test('typed lifecycle cancellation owns and removes the active command tree', async () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const data = lifecycleFixture(root, authority, { longBuild: true });
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-cancel-5803',
      projectRoot: root,
      target: 'fixture',
      config: data.config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: captureLiveSnapshotForTest,
      getActiveMobileBuildFn: () => null,
    });
    assert.equal(started.ok, true);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(started.buildId);
      if (row?.command_role === 'targetBuild' && row?.process_pid) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    const cancelled = await cancelReleaseBuild(started.buildId, { db });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const row = await waitForBuild(db, started.buildId);
    assert.equal(row.status, 'cancelled');
    assert.ok(['cancelled', 'killed_after_grace'].includes(JSON.parse(row.typed_result).outcome));
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
  } finally {
    db.close();
  }
});

test('artifact collection rejects traversal and symlink escape', async (t) => {
  const root = fixture();
  const outside = fixture();
  writeFileSync(join(outside, 'outside.txt'), 'outside', 'utf8');
  await assert.rejects(resolveArtifacts(root, ['../outside.txt']), /escapes project root/);
  const link = join(root, 'linked.txt');
  try {
    symlinkSync(join(outside, 'outside.txt'), link);
  } catch {
    t.skip('symlink creation is unavailable');
    return;
  }
  assert.deepEqual(await resolveArtifacts(root, ['linked.txt']), []);
});

test('Dispatch sends authority, a release tag, durable intent, idempotency, and capabilities but never executable commands', () => {
  const source = readFileSync(resolve('src/modules/remote-build-client.js'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(source, /intendedAuthority:\s*node\.nodeId/);
  assert.match(source, /releaseTag:\s*exactTag/);
  assert.match(source, /releaseIntent:/);
  assert.match(source, /idempotencyKey:/);
  assert.match(source, /commandCapabilities:/);
  assert.doesNotMatch(source, /build:send[\s\S]{0,800}(?:commandSpec|buildCommand|executable)\s*:/);
  assert.doesNotMatch(source, /snapshotDigest|snapshotPayload/);
  assert.match(server, /claimReleaseIntent/);
  assert.match(server, /\['fetch', 'origin', 'tag', releaseTag\]/);
  assert.doesNotMatch(server, /syncCrossNodeBuildTarget|unpackBuildSourceSnapshot|msg\.snapshotPayload/);
  assert.match(server, /supportsTypedCommandProtocol/);
  assert.match(server, /build:cancel/);
});

test('fixed dependency bootstrap is typed while native IPA and Fastlane remain separate', () => {
  const bootstrap = readFileSync(resolve('src/modules/native-dependency-bootstrap.js'), 'utf8');
  const runner = readFileSync(resolve('src/modules/build-runner.js'), 'utf8');
  assert.match(bootstrap, /fixedNpmCommand\(\['ci', '--ignore-scripts'\],\s*\{\s*env\s*\}\)/);
  assert.match(bootstrap, /executable:\s*execPath,\s*args:\s*\[bundledNpmCli,\s*\.\.\.args\]/);
  assert.match(bootstrap, /executable:\s*electronPath,\s*args/);
  assert.doesNotMatch(bootstrap, /command:\s*['"`](?:npm|node)/);
  assert.match(runner, /runNativeIosBuild/);
  assert.match(runner, /runIosFastlaneUpload/);
  assert.match(runner, /runSelfRole\(rootVerifyRecord, 'rootVerify'\)/);
  assert.match(runner, /runSelfRole\(targetVerifyRecord, 'targetVerify'\)/);
  assert.match(runner, /runSelfRole\(versionRecord, 'version'\)/);
  assert.match(runner, /runSelfRole\(notesRecord, 'releaseNotes'\)/);
  assert.doesNotMatch(runner, /kind === 'ipa'[\s\S]{0,500}releaseCommandToExecSpec/);
});

test('direct release execution preserves exact inert argv and reports no fallback', async () => {
  const root = fixture();
  const helper = join(root, 'scripts', 'argv.mjs');
  writeFileSync(helper, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const args = [
    ' spaced ',
    '$HOME',
    '&& touch forbidden',
    'a|b',
    'semi;colon',
    '"quoted"',
    '雪',
  ];
  const commandRecord = directRecord(root, 'targetBuild', [helper, ...args], authority);
  const audit = [];
  const chunks = [];
  const result = await runReleaseCommand(commandRecord, {
    authority,
    timeoutMs: 10_000,
    logStream: { write: chunk => chunks.push(String(chunk)) },
    label: 'targetBuild',
    project: 'fixture',
    requestKey: '5803:exact-argv',
    audit: event => audit.push(event),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.typedResult.outcome, 'completed');
  assert.deepEqual(JSON.parse(result.stdout), args);
  assert.equal(audit.at(-1).fallbackAttempted, false);
  assert.equal(audit.at(-1).fallbackNodeId, null);
  assert.equal(readFileSync(helper, 'utf8').includes('forbidden'), false);
});

test('legacy classifier refuses ambiguous text, creates inactive shell candidates, and requires digest-bound approval', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const ambiguous = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'node scripts/build.mjs',
    projectRoot: root,
    authority,
    sourceField: 'targets.win.buildCommand',
  });
  assert.equal(ambiguous.spec, null);
  assert.equal(ambiguous.migration.state, 'edit_required');

  const candidate = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'printf ok && printf done',
    projectRoot: root,
    authority,
    sourceField: 'targets.win.buildCommand',
  });
  assert.equal(candidate.spec.mode, 'shell');
  assert.equal(candidate.spec.approval.confirmed, false);
  assert.equal(candidate.migration.state, 'shell_confirmation_required');

  const approved = approveReleaseShellRecord(candidate, authority);
  assert.equal(releaseCommandState(approved, authority).executable, true);
  const edited = {
    ...approved,
    spec: { ...approved.spec, command: `${approved.spec.command} ` },
  };
  const stale = releaseCommandState(edited, authority);
  assert.equal(stale.executable, false);
  assert.equal(stale.approvalRequired, true);
});

test('typed release records reject cross-node ownership and old-client string edits invalidate active state', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root, { nodeId: 'node-a' });
  const active = directRecord(root, 'targetBuild', ['--version'], authority);
  const wrongNode = releaseCommandAuthority(root, { nodeId: 'node-b' });
  assert.equal(releaseCommandState(active, wrongNode).executable, false);
  assert.equal(releaseCommandState(active, wrongNode).disabledReason, 'command_platform_incompatible');

  const rewritten = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'node changed-by-old-client.mjs',
    existingRecord: active,
    projectRoot: root,
    authority,
    sourceField: 'targets.win.buildCommand',
    writer: 'api-compatibility',
  });
  assert.equal(rewritten.spec, null);
  assert.equal(rewritten.migration.state, 'edit_required');
});

test('schema-v2 legacy platforms migrate additively and remain preserved after setup writes', () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    version: '1.0.0',
    scripts: { build: 'node build.mjs' },
  }), 'utf8');
  const legacyPlatforms = {
    win: {
      buildCommand: 'npm run build',
      artifacts: ['dist/*.exe'],
    },
  };
  writeFileSync(join(root, 'orbit-release.json'), `${JSON.stringify({
    displayName: 'Fixture',
    platforms: legacyPlatforms,
  }, null, 2)}\n`, 'utf8');

  const before = readReleaseConfig(root);
  assert.equal(before.enabled, true);
  assert.equal(before.config.schemaVersion, RELEASE_SCHEMA_VERSION);
  assert.equal(before.config.targets.win.commandRecords.build.migration.state, 'migrated_exec_active');

  writeReleaseConfig(root, [{
    id: 'linux-zip',
    target: {
      label: 'Linux zip',
      platform: 'linux',
      buildCommand: 'npm run build',
      artifacts: ['dist/*.zip'],
      kind: 'zip',
    },
  }], { projectSlug: 'fixture' });
  const persisted = JSON.parse(readFileSync(join(root, 'orbit-release.json'), 'utf8'));
  assert.equal(persisted.schemaVersion, 3);
  assert.deepEqual(persisted.legacyPlatforms, legacyPlatforms);
  assert.equal(persisted.targets.win.buildCommand, legacyPlatforms.win.buildCommand);
});

test('production release build path has no raw shell execution or command reconstruction', () => {
  const buildRunner = readFileSync(resolve('src/modules/build-runner.js'), 'utf8');
  const releaseRoute = readFileSync(resolve('src/routes/release.js'), 'utf8');
  assert.doesNotMatch(buildRunner, /spawn\s*\(\s*command\s*,\s*\[\]\s*,\s*\{[\s\S]{0,300}?shell\s*:\s*true/);
  assert.doesNotMatch(buildRunner, /function\s+runCommand\s*\(\s*command/);
  assert.doesNotMatch(releaseRoute, /spawnSync\s*\(\s*command\s*,\s*\[\]\s*,\s*\{[\s\S]{0,250}?shell\s*:\s*true/);
  assert.doesNotMatch(releaseRoute, /spawnSync\s*\(\s*`\$\{command\}/);
});
