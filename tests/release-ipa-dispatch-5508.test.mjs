import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { BuildRunner } from '../src/build-runner.js';
import { generateIosFastfile } from '../src/fastfile-gen.js';
import { getCurrentGitBranch } from '../src/mobile-build-helpers.js';
import { resolveIosDispatchConfig, startReleaseBuild, _activeReleaseBuildsForTests } from '../src/modules/build-runner.js';
import { captureBuildSourceSnapshotForTests } from '../src/modules/build-source-snapshot.js';
import { normalizeReleaseConfig, readReleaseConfig, validateEditableReleaseConfig } from '../src/modules/release-config.js';
import { createReleaseExecSpec, releaseCommandAuthority } from '../src/modules/release-command.js';
import { validateReleaseBuildRequest } from '../src/routes/release.js';
import { approveLegacyReleaseCommandsForTest } from './helpers/release-typed-fixture.mjs';

const releaseGitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Release IPA Test',
  GIT_AUTHOR_EMAIL: 'release-ipa@test.local',
  GIT_COMMITTER_NAME: 'Release IPA Test',
  GIT_COMMITTER_EMAIL: 'release-ipa@test.local',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function releaseGit(projectRoot, args) {
  return execFileSync('git', args, { cwd: projectRoot, env: releaseGitEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function initializeReleaseRepository(projectRoot, version = '1.0.0') {
  if (!existsSync(join(projectRoot, 'package.json'))) {
    writeFileSync(join(projectRoot, 'package.json'), `${JSON.stringify({ name: 'ipa-fixture', version }, null, 2)}\n`, 'utf8');
  }
  releaseGit(projectRoot, ['init', '--initial-branch=master']);
  releaseGit(projectRoot, ['add', '-A']);
  releaseGit(projectRoot, ['commit', '-m', 'initialize IPA fixture']);
  return releaseGit(projectRoot, ['rev-parse', 'HEAD']);
}

function fakeBuildDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      if (/SELECT 1 FROM builds WHERE id = \?/i.test(sql)) {
        return { get: id => (rows.has(Number(id)) ? { 1: 1 } : undefined) };
      }
      if (/INSERT INTO builds/i.test(sql)) {
        return {
          run: row => rows.set(Number(row.id), {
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
          }),
        };
      }
      if (/UPDATE builds SET/i.test(sql)) {
        return { run: ({ id, ...fields }) => rows.set(Number(id), { ...(rows.get(Number(id)) || {}), ...fields }) };
      }
      if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) {
        return { get: id => rows.get(Number(id)) || null };
      }
      throw new Error(`Unexpected SQL in fake db: ${sql}`);
    },
  };
}

function ipaReleaseConfig(targets = null, projectRoot = process.cwd()) {
  const config = normalizeReleaseConfig({
    displayName: 'Native iOS App',
    verifyCommand: 'exit 0',
    targets: targets || {
      testflight: {
        label: 'iOS IPA',
        platform: 'ios',
        artifacts: ['native-output/*.ipa'],
        kind: 'ipa',
      },
    },
  }, { projectRoot }).config;
  const authority = releaseCommandAuthority(projectRoot);
  config.commandRecords.verify = {
    recordVersion: 1,
    role: 'rootVerify',
    spec: createReleaseExecSpec({
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
      authority,
      label: 'Typed IPA root verification fixture',
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role: 'rootVerify',
      sourceField: 'verifyCommand',
      sourceDigest: 'typed-ipa-test-fixture',
      legacy: { original: null },
      originPlatform: authority.platform,
      reasonCodes: ['explicit_test_fixture'],
    },
  };
  return approveLegacyReleaseCommandsForTest(config, projectRoot);
}

async function waitForTerminalRow(db, buildId) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const row = db.rows.get(Number(buildId));
    if (row?.status !== 'running') return row;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return db.rows.get(Number(buildId));
}

test('kind ipa forbids buildCommand and accepts the native-only schema contract', () => {
  const nativeOnly = {
    label: 'iOS IPA',
    platform: 'ios',
    artifacts: ['native-output/*.ipa'],
    kind: 'ipa',
  };
  const normalized = normalizeReleaseConfig({ displayName: 'iOS App', targets: { ios: nativeOnly } });
  assert.equal(normalized.enabled, true);
  assert.equal(Object.hasOwn(normalized.config.targets.ios, 'buildCommand'), false);
  assert.equal(Object.hasOwn(normalized.config.targets.ios, 'autoUpload'), false);

  const uploadCapable = normalizeReleaseConfig({
    displayName: 'iOS App',
    targets: { ios: { ...nativeOnly, autoUpload: true, uploadLane: 'testflight', uploadBranch: 'master' } },
  });
  assert.equal(uploadCapable.enabled, true);
  assert.deepEqual(
    {
      autoUpload: uploadCapable.config.targets.ios.autoUpload,
      uploadLane: uploadCapable.config.targets.ios.uploadLane,
      uploadBranch: uploadCapable.config.targets.ios.uploadBranch,
    },
    { autoUpload: true, uploadLane: 'testflight', uploadBranch: 'master' },
  );

  const forbidden = normalizeReleaseConfig({
    displayName: 'iOS App',
    targets: { ios: { ...nativeOnly, buildCommand: 'npm run ios:release' } },
  });
  assert.equal(forbidden.enabled, false);
  assert.ok(forbidden.details.includes("targets.ios.buildCommand is forbidden when kind is 'ipa'; Orbit runs the native iOS Fastlane build."));

  const editable = validateEditableReleaseConfig({
    displayName: 'iOS App',
    targets: { ios: { ...nativeOnly, buildCommand: 'fastlane build_only' } },
  });
  assert.equal(editable.enabled, false);
  assert.ok(editable.details.includes("targets.ios.buildCommand is forbidden when kind is 'ipa'; Orbit runs the native iOS Fastlane build."));
});

test('kind ipa permits omitted artifacts while validating explicitly configured artifacts', () => {
  const omittedArtifacts = normalizeReleaseConfig({
    displayName: 'HereForIt',
    targets: {
      'ios-testflight': {
        label: 'iOS TestFlight',
        platform: 'ios',
        kind: 'ipa',
        autoUpload: true,
      },
    },
  });
  assert.equal(omittedArtifacts.enabled, true, omittedArtifacts.details?.join('\n'));
  assert.deepEqual(omittedArtifacts.config.targets['ios-testflight'].artifacts, []);

  const invalidExplicitArtifacts = normalizeReleaseConfig({
    displayName: 'iOS App',
    targets: {
      ios: { label: 'iOS IPA', platform: 'ios', kind: 'ipa', artifacts: [] },
    },
  });
  assert.equal(invalidExplicitArtifacts.enabled, false);
  assert.ok(invalidExplicitArtifacts.details.includes('targets.ios.artifacts must be a non-empty array.'));

  const missingNonIpaArtifacts = normalizeReleaseConfig({
    displayName: 'Desktop App',
    targets: {
      win: { label: 'Windows installer', platform: 'win', kind: 'installer', buildCommand: 'npm run dist:win' },
    },
  });
  assert.equal(missingNonIpaArtifacts.enabled, false);
  assert.ok(missingNonIpaArtifacts.details.includes('targets.win.artifacts must be a non-empty array.'));
});

test('readReleaseConfig accepts a HereForIt-style ipa target without artifacts', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-hereforit-release-config-'));
  try {
    writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify({
      displayName: 'HereForIt',
      targets: {
        'ios-testflight': {
          label: 'iOS TestFlight',
          platform: 'ios',
          kind: 'ipa',
          autoUpload: true,
        },
      },
    }), 'utf8');
    const result = readReleaseConfig(projectRoot);
    assert.equal(result.enabled, true, result.details?.join('\n'));
    assert.deepEqual(result.config.targets['ios-testflight'].artifacts, []);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('extracted branch helper preserves the legacy BuildRunner branch behavior', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-branch-helper-'));
  const legacyLogic = (root) => {
    try {
      const headPath = join(root, '.git', 'HEAD');
      if (!existsSync(headPath)) return null;
      const head = readFileSync(headPath, 'utf8').trim();
      const match = head.match(/^ref:\s+refs\/heads\/(.+)$/);
      return match ? match[1] : head.slice(0, 8);
    } catch {
      return null;
    }
  };
  try {
    const runner = new BuildRunner('branch-fixture', projectRoot, 'ios-debug');
    assert.equal(getCurrentGitBranch(projectRoot), legacyLogic(projectRoot));
    assert.equal(runner._getCurrentBranch(), legacyLogic(projectRoot));
    mkdirSync(join(projectRoot, '.git'));
    writeFileSync(join(projectRoot, '.git', 'HEAD'), 'ref: refs/heads/feature/ios-upload\n');
    assert.equal(getCurrentGitBranch(projectRoot), legacyLogic(projectRoot));
    assert.equal(runner._getCurrentBranch(), 'feature/ios-upload');
    writeFileSync(join(projectRoot, '.git', 'HEAD'), '0123456789abcdef\n');
    assert.equal(getCurrentGitBranch(projectRoot), legacyLogic(projectRoot));
    assert.equal(runner._getCurrentBranch(), '01234567');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Dispatch iOS config matches legacy precedence for upload settings', () => {
  const target = { uploadLane: 'testflight', uploadBranch: 'release' };
  const defaults = resolveIosDispatchConfig({ mobile: { ios: {} } }, 'ios-app', target, () => null);
  assert.equal(defaults.uploadLane, 'testflight');
  assert.equal(defaults.uploadBranch, 'release');
  assert.equal(defaults.uploadTimeoutMs, 1_200_000);
  assert.equal(defaults.autoUploadDisabled, false);

  const configured = resolveIosDispatchConfig({
    mobile: { ios: { upload_lane: 'orbit_testflight', upload_branch: 'master', upload_timeout_ms: 42_000, auto_upload: false } },
  }, 'ios-app', target, () => null);
  assert.equal(configured.uploadLane, 'orbit_testflight');
  assert.equal(configured.uploadBranch, 'master');
  assert.equal(configured.uploadTimeoutMs, 42_000);
  assert.equal(configured.autoUploadDisabled, true);
});

test('iOS build request validates uploadIntent and safely defaults an omitted intent', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-ios-request-intent-'));
  try {
    writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify({
      schemaVersion: 2,
      displayName: 'iOS App',
      targets: {
        'ios-testflight': {
          label: 'iOS TestFlight', platform: 'ios', artifacts: ['native-output/*.ipa'], kind: 'ipa', autoUpload: true,
        },
      },
    }));
    const config = { projects: { fixture: { path: projectRoot } } };
    const invalid = validateReleaseBuildRequest({ config, project: 'fixture', target: 'ios-testflight', uploadIntent: 'automatic' });
    if (process.platform !== 'darwin') {
      assert.equal(invalid.ok, false);
      assert.equal(invalid.code, 409);
      assert.equal(invalid.typedError, 'command_platform_incompatible');
      return;
    }
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 400);
    const omitted = validateReleaseBuildRequest({ config, project: 'fixture', target: 'ios-testflight' });
    assert.equal(omitted.ok, true);
    assert.equal(omitted.uploadIntent, 'build_only');
    const explicit = validateReleaseBuildRequest({ config, project: 'fixture', target: 'ios-testflight', uploadIntent: 'testflight' });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.uploadIntent, 'testflight');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Dispatch preflight accepts typed artifact-path verification for archive and TestFlight targets', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-ios-artifact-preflight-'));
  try {
    mkdirSync(join(projectRoot, 'scripts'), { recursive: true });
    writeFileSync(join(projectRoot, 'scripts', 'verify-ios-health-privacy.cjs'), 'process.exit(0);\n', 'utf8');
    const verifier = 'node scripts/verify-ios-health-privacy.cjs --ipa "$ORBIT_ARTIFACT_PATH"';
    writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify({
      displayName: 'HereForIt',
      targets: {
        'ios-archive': { label: 'iOS archive', platform: 'ios', kind: 'ipa', verifyCommand: verifier },
        'ios-testflight': { label: 'iOS TestFlight', platform: 'ios', kind: 'ipa', verifyCommand: verifier, autoUpload: true },
      },
    }), 'utf8');
    const config = { projects: { hereforit: { path: projectRoot } } };
    for (const target of ['ios-archive', 'ios-testflight']) {
      const result = validateReleaseBuildRequest({ config, project: 'hereforit', target, uploadIntent: 'build_only' });
      assert.equal(result.ok, process.platform === 'darwin', JSON.stringify(result));
      if (process.platform === 'darwin') {
        assert.equal(result.releaseConfig.targets[target].commandStates.verify.executable, true);
        assert.equal(result.releaseConfig.targets[target].commandStates.verify.approvalRequired, false);
      }
    }
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Dispatch preserves typed verifier failures while structurally invalid config keeps the generic error', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-ios-preflight-errors-'));
  try {
    mkdirSync(join(projectRoot, 'scripts'), { recursive: true });
    writeFileSync(join(projectRoot, 'scripts', 'verify.cjs'), 'process.exit(0);\n', 'utf8');
    writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify({
      displayName: 'HereForIt',
      targets: {
        ios: {
          label: 'iOS archive', platform: 'ios', kind: 'ipa',
          verifyCommand: 'node scripts/verify.cjs "$UNAPPROVED_PATH"',
        },
      },
    }), 'utf8');
    const config = { projects: { hereforit: { path: projectRoot } } };
    const approval = validateReleaseBuildRequest({ config, project: 'hereforit', target: 'ios' });
    assert.equal(approval.ok, false);
    assert.equal(approval.typedError, 'command_approval_required');
    assert.match(approval.error, /targetVerify requires explicit shell approval or migration/);
    assert.notEqual(approval.error, 'Release config is missing or invalid.');

    writeFileSync(join(projectRoot, 'orbit-release.json'), '{"displayName":', 'utf8');
    const invalid = validateReleaseBuildRequest({ config, project: 'hereforit', target: 'ios' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'Release config is missing or invalid.');
    assert.equal(invalid.typedError, undefined);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Dispatch UI exposes explicit iOS actions and threads durable upload intent across local and relay requests', () => {
  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  const route = readFileSync(join(process.cwd(), 'src', 'routes', 'release.js'), 'utf8');
  const remoteClient = readFileSync(join(process.cwd(), 'src', 'modules', 'remote-build-client.js'), 'utf8');
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const queue = readFileSync(join(process.cwd(), 'src', 'queue.js'), 'utf8');
  assert.match(dashboard, /Build and upload to TestFlight/);
  assert.match(dashboard, /Build only/);
  assert.match(dashboard, /Build and upload this version to TestFlight\? Orbit will build the iOS app/);
  assert.match(dashboard, /confirmModal\(/);
  assert.match(dashboard, /uploadIntent: laneUploadIntent/);
  assert.match(dashboard, /uploadIntent === 'upload' \? 'testflight'/);
  assert.match(route, /uploadIntent: req\.body\?\.uploadIntent/);
  assert.match(remoteClient, /uploadIntent,/);
  assert.match(server, /requestedAction === 'ios-ship'[\s\S]*?'testflight'/);
  assert.match(queue, /upload_intent\s+TEXT/);
  assert.match(queue, /upload_outcome\s+TEXT/);
});

test('Dispatch kind ipa uses generated Fastfile build_only lane and normal build reporting', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-dispatch-ipa-'));
  const db = fakeBuildDb();
  const calls = [];
  const projectConfig = {
    mobile: {
      ios: {
        workspace: 'ios/Native/Native.xcworkspace',
        scheme: 'NativeRelease',
        output_dir: 'native-output',
        fastlane_dir: 'ios/Native/fastlane',
        build_timeout_ms: 12_345,
        appstore_key_path: 'test-key-path',
        appstore_key_id: 'test-key-id',
        appstore_issuer_id: 'test-issuer-id',
      },
    },
  };
  const iosFastlane = {
    generateIosFastfile,
    async runIosFastlaneUpload(root, lane, env, callbacks) {
      calls.push({ root, lane, env, callbacks });
      callbacks.onStdoutLine(`using ${env.ORBIT_ASC_KEY_ID}`);
      mkdirSync(join(root, 'native-output'), { recursive: true });
      writeFileSync(join(root, 'native-output', 'Native.ipa'), 'ipa-test-artifact');
      return { exitCode: 0, stdout: 'built', stderr: '' };
    },
  };
  let started;

  try {
    initializeReleaseRepository(projectRoot);
    started = startReleaseBuild({
      project: 'native-ios',
      projectRoot,
      projectConfig,
      target: 'testflight',
      config: ipaReleaseConfig(null, projectRoot),
      db,
      node: 'mac-builder',
      getSecretFn: () => null,
      getActiveMobileBuildFn: () => null,
      iosFastlane,
    });
    assert.equal(started.ok, true);
    assert.equal(db.rows.get(Number(started.buildId)).status, 'running');

    const row = await waitForTerminalRow(db, started.buildId);
    assert.equal(row.status, 'succeeded', row.verify_output || row.error || 'no diagnostic');
    assert.equal(row.kind, 'ipa');
    assert.equal(row.target, 'testflight');
    assert.equal(row.verify_result, 'passed');
    assert.equal(JSON.parse(row.artifact_manifest).length, 1);

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.root, projectRoot);
    assert.equal(call.lane, 'build_only');
    assert.notEqual(call.lane, 'orbit_testflight');
    assert.equal(call.env.ORBIT_IOS_WORKSPACE, join(projectRoot, 'ios/Native/Native.xcworkspace'));
    assert.equal(call.env.ORBIT_IOS_SCHEME, 'NativeRelease');
    assert.equal(call.env.ORBIT_IOS_OUTPUT_DIR, join(projectRoot, 'native-output'));
    assert.equal(call.env.ORBIT_ASC_KEY_PATH, 'test-key-path');
    assert.equal(call.env.ORBIT_ASC_KEY_ID, 'test-key-id');
    assert.equal(call.env.ORBIT_ASC_ISSUER_ID, 'test-issuer-id');
    assert.equal(call.env.ORBIT_TESTFLIGHT_CHANGELOG, '');
    assert.ok(call.env.PATH);
    assert.equal(call.callbacks.fastlaneDir, 'ios/Native/fastlane');
    assert.equal(call.callbacks.timeoutMs, 12_345);
    assert.equal(existsSync(join(projectRoot, 'ios/Native/fastlane/Fastfile')), true);

    const logText = readFileSync(started.logPath, 'utf8');
    assert.match(logText, /native iOS Fastlane lane=build_only/);
    assert.match(logText, /\[REDACTED\]/);
    assert.doesNotMatch(logText, /test-key-id/);
  } finally {
    _activeReleaseBuildsForTests.delete('native-ios:testflight');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('tagged iOS releases use the native runner from a detached worktree without declared artifacts', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-tagged-ipa-'));
  const releaseBuildRoot = mkdtempSync(join(tmpdir(), 'orbit-tagged-ipa-worktrees-'));
  const db = fakeBuildDb();
  const commit = initializeReleaseRepository(projectRoot, '1.2.46');
  const roots = [];
  const config = normalizeReleaseConfig({
    displayName: 'HereForIt',
    targets: {
      'ios-testflight': {
        label: 'iOS TestFlight',
        platform: 'ios',
        kind: 'ipa',
      },
    },
  }, { projectRoot }).config;
  let started;
  try {
    started = startReleaseBuild({
      project: 'hereforit-tagged-fixture',
      projectRoot,
      projectConfig: { mobile: { ios: { output_dir: 'native-output' } } },
      target: 'ios-testflight',
      config,
      db,
      sourceRef: 'HEAD',
      versionRecordCommit: commit,
      isolatedSelfBuild: true,
      releaseBuildRoot,
      getActiveMobileBuildFn: () => null,
      installTaggedDependenciesFn: async ({ worktreePath }) => {
        roots.push(worktreePath);
        assert.notEqual(worktreePath, projectRoot);
        assert.equal(releaseGit(worktreePath, ['rev-parse', 'HEAD']), commit);
      },
      iosFastlane: {
        generateIosFastfile() {},
        async runIosFastlaneUpload(root, lane) {
          roots.push(root);
          assert.equal(lane, 'build_only');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    assert.equal(started.ok, true);
    await started.promise;
    const row = db.rows.get(Number(started.buildId));
    assert.equal(roots.length, 2);
    assert.equal(roots[0], roots[1]);
    assert.equal(row.source_commit, commit);
    assert.equal(row.version_commit, commit);
    assert.doesNotMatch(readFileSync(started.logPath, 'utf8'), /must declare at least one artifact/);
    assert.equal(existsSync(roots[0]), false, 'owned detached worktree must be cleaned after the build');
  } finally {
    _activeReleaseBuildsForTests.delete('hereforit-tagged-fixture:ios-testflight');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(releaseBuildRoot, { recursive: true, force: true });
  }
});

test('canonical Dispatch persists pre-launch Fastfile compatibility failures before preparation', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-dispatch-fastfile-6476-'));
  const db = fakeBuildDb();
  const calls = [];
  let started;
  try {
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({
      version: '1.0.0',
      scripts: { build: 'must-not-run', 'cap-sync-ios': 'must-not-run' },
      dependencies: { '@capacitor/cli': '7.0.0' },
    }), 'utf8');
    const fastlaneDirectory = join(projectRoot, 'ios', 'App', 'fastlane');
    mkdirSync(fastlaneDirectory, { recursive: true });
    writeFileSync(join(fastlaneDirectory, 'Fastfile'), `default_platform(:ios)\nplatform :ios do\n  lane :company_release do\n    UI.message("custom")\n  end\nend\n`, 'utf8');
    initializeReleaseRepository(projectRoot);

    started = startReleaseBuild({
      project: 'canonical-ios-fastfile-failure',
      projectRoot,
      projectConfig: { mobile: { ios: { fastlane_dir: 'ios/App/fastlane' } } },
      target: 'testflight',
      uploadIntent: 'build_only',
      config: ipaReleaseConfig(null, projectRoot),
      db,
      getSecretFn: () => null,
      getActiveMobileBuildFn: () => null,
      iosReleaseNumbering: async () => { throw new Error('build-only must not query App Store Connect'); },
      iosFastlane: {
        async runIosFastlaneUpload(...args) {
          calls.push(args);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    assert.equal(started.ok, true);
    const row = await waitForTerminalRow(db, started.buildId);
    assert.equal(row.status, 'failed-verify');
    assert.equal(row.verify_result, 'failed');
    assert.match(row.verify_output, /Custom iOS Fastfile.*missing required lane 'orbit_build'/, readFileSync(started.logPath, 'utf8'));
    assert.equal(calls.length, 0);
    let logText = '';
    for (let attempt = 0; attempt < 50; attempt += 1) {
      logText = readFileSync(started.logPath, 'utf8');
      if (logText.includes('canonical mobile release failed: Custom iOS Fastfile')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(logText, /canonical mobile release failed: Custom iOS Fastfile/);
    assert.doesNotMatch(logText, /ios web build|ios native preparation/);
  } finally {
    _activeReleaseBuildsForTests.delete('canonical-ios-fastfile-failure:testflight');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('canonical TestFlight query failure persists the actionable App Store error before verification or native work', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-dispatch-asc-failure-6484-'));
  const db = fakeBuildDb();
  const calls = [];
  let started;
  try {
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({
      version: '1.2.40',
      scripts: { build: 'must-not-run', 'cap-sync-ios': 'must-not-run' },
      dependencies: { '@capacitor/cli': '7.0.0' },
    }), 'utf8');
    initializeReleaseRepository(projectRoot, '1.2.40');
    started = startReleaseBuild({
      project: 'canonical-ios-asc-failure',
      projectRoot,
      projectConfig: { apple_app_id: '123456789', mobile: { ios: {} } },
      target: 'testflight',
      uploadIntent: 'testflight',
      config: ipaReleaseConfig(null, projectRoot),
      db,
      getSecretFn: () => null,
      getActiveMobileBuildFn: () => null,
      iosReleaseNumbering: async () => {
        calls.push('app-store-query');
        throw new Error('App Store Connect version validation failed: mocked authentication failure.');
      },
      iosFastlane: {
        async runIosFastlaneUpload() {
          calls.push('fastlane');
          return { exitCode: 0 };
        },
      },
    });
    assert.equal(started.ok, true);
    const row = await waitForTerminalRow(db, started.buildId);
    assert.equal(row.status, 'failed-verify');
    assert.equal(row.verify_result, 'failed');
    assert.match(row.verify_output, /mocked authentication failure/);
    assert.deepEqual(calls, ['app-store-query']);
    const logText = readFileSync(started.logPath, 'utf8');
    assert.match(logText, /App Store Connect version validation failed: mocked authentication failure/);
    assert.doesNotMatch(logText, /root verification passed|ios web build|ios native preparation/);
  } finally {
    _activeReleaseBuildsForTests.delete('canonical-ios-asc-failure:testflight');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('resolved App Store version and build persist on the running/history row before native preparation', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-dispatch-asc-persist-6484-'));
  const db = fakeBuildDb();
  let started;
  try {
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({
      version: '1.2.40',
      scripts: { build: 'must-not-run', 'cap-sync-ios': 'must-not-run' },
      dependencies: { '@capacitor/cli': '7.0.0' },
    }), 'utf8');
    const fastlaneDirectory = join(projectRoot, 'ios', 'App', 'fastlane');
    mkdirSync(fastlaneDirectory, { recursive: true });
    writeFileSync(join(fastlaneDirectory, 'Fastfile'), 'platform :ios do\n  lane :custom_only do\n  end\nend\n', 'utf8');
    initializeReleaseRepository(projectRoot);
    started = startReleaseBuild({
      project: 'canonical-ios-asc-persist',
      projectRoot,
      projectConfig: { apple_app_id: '123456789', mobile: { ios: { fastlane_dir: 'ios/App/fastlane' } } },
      target: 'testflight',
      uploadIntent: 'testflight',
      requestedVersion: '1.2.41',
      requestedBuildNumber: 30,
      snapshotBuild: true,
      captureSnapshotFn: ({ projectRoot: sourceRoot }) => Promise.resolve(captureBuildSourceSnapshotForTests(sourceRoot)),
      config: ipaReleaseConfig(null, projectRoot),
      db,
      getSecretFn: () => null,
      getActiveMobileBuildFn: () => null,
      iosReleaseNumbering: async ({ requestedVersion, requestedBuildNumber }) => ({
        version: requestedVersion,
        buildNumber: requestedBuildNumber,
        versionSource: 'user',
        buildNumberSource: 'user',
        latestReleasedVersion: '1.2.40',
        latestUploadedBuildNumber: 29,
      }),
    });
    assert.equal(started.ok, true);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const running = db.rows.get(Number(started.buildId));
      if (running?.version === '1.2.41' && running?.build_number === 30) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const row = await waitForTerminalRow(db, started.buildId);
    assert.equal(row.version, '1.2.41');
    assert.equal(row.build_number, 30);
    assert.equal(row.status, 'failed-verify');
    assert.doesNotMatch(readFileSync(started.logPath, 'utf8'), /ios web build|ios native preparation/);
  } finally {
    _activeReleaseBuildsForTests.delete('canonical-ios-asc-persist:testflight');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Dispatch native iOS upload gate matrix never reaches a live Fastlane upload', async (t) => {
  const cases = [
    {
      name: 'matching branch, declared capability, and TestFlight intent uploads',
      branch: 'master', intent: 'testflight', autoUpload: true,
      expectedLane: 'orbit_testflight', expectedOutcome: 'upload-completed', expectedStatus: 'succeeded',
      expectedMessage: 'Uploaded to TestFlight.',
    },
    {
      name: 'branch name is irrelevant when its commit is protected-branch reachable',
      branch: 'feature/native', intent: 'testflight', autoUpload: true,
      expectedLane: 'orbit_testflight', expectedOutcome: 'upload-completed', expectedStatus: 'succeeded',
      expectedMessage: 'Uploaded to TestFlight.',
    },
    {
      name: 'project auto-upload disable builds only',
      branch: 'master', intent: 'testflight', autoUpload: true, autoUploadDisabled: true,
      expectedLane: 'build_only', expectedOutcome: 'build-only-by-safety-gate', expectedStatus: 'upload-refused',
      expectedMessage: 'auto_upload_disabled',
    },
    {
      name: 'build-only request wins on an approved branch',
      branch: 'master', intent: 'build_only', autoUpload: true,
      expectedLane: 'build_only', expectedOutcome: 'build-only-by-request', expectedStatus: 'succeeded',
      expectedMessage: 'you chose Build only',
    },
    {
      name: 'missing credentials force a safe build-only lane',
      branch: 'master', intent: 'testflight', autoUpload: true, missingCredentials: true,
      expectedLane: 'build_only', expectedOutcome: 'build-only-by-safety-gate', expectedStatus: 'upload-refused',
      expectedMessage: 'App Store Connect credentials are incomplete',
    },
    {
      name: 'detached HEAD at a protected commit uploads',
      detached: true, intent: 'testflight', autoUpload: true,
      expectedLane: 'orbit_testflight', expectedOutcome: 'upload-completed', expectedStatus: 'succeeded',
      expectedMessage: 'Uploaded to TestFlight.',
    },
    {
      name: 'unmerged ship branch commit builds only with provenance reason',
      branch: 'orbit/ship-1.0.1', unmerged: true, intent: 'testflight', autoUpload: true,
      expectedLane: 'build_only', expectedOutcome: 'build-only-by-safety-gate', expectedStatus: 'upload-refused',
      expectedMessage: 'source_commit_not_reachable',
    },
    {
      name: 'ipa kind without target declaration cannot upload',
      branch: 'master', intent: 'testflight', autoUpload: false,
      expectedLane: 'build_only', expectedOutcome: 'build-only-by-safety-gate', expectedStatus: 'upload-refused',
      expectedMessage: 'auto_upload_not_declared',
    },
    {
      name: 'invalid configured upload lane fails explicitly before Fastlane',
      branch: 'master', intent: 'testflight', autoUpload: true, uploadLane: 'beta_magic',
      expectedLane: null, expectedOutcome: 'upload-failed', expectedStatus: 'failed',
      expectedMessage: "project's TestFlight upload setting is invalid",
    },
    {
      name: 'mocked Fastlane upload failure is persisted as upload-failed',
      branch: 'master', intent: 'testflight', autoUpload: true, fastlaneThrows: true,
      expectedLane: 'orbit_testflight', expectedOutcome: 'upload-failed', expectedStatus: 'failed',
      expectedMessage: 'The TestFlight upload failed',
    },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const slug = `ios-matrix-${cases.indexOf(fixture)}`;
      const projectRoot = mkdtempSync(join(tmpdir(), `${slug}-`));
      const db = fakeBuildDb();
      const calls = [];
      const iosConfig = {
        workspace: 'ios/App/App.xcworkspace',
        output_dir: 'native-output',
        upload_branch: 'master',
        upload_lane: fixture.uploadLane || 'testflight',
        build_timeout_ms: 12_345,
        upload_timeout_ms: 23_456,
        ...(fixture.autoUploadDisabled ? { auto_upload: false } : {}),
        ...(fixture.missingCredentials ? {} : {
          appstore_key_path: 'TEST_ASC_PATH',
          appstore_key_id: 'TEST_ASC_ID',
          appstore_issuer_id: 'TEST_ASC_ISSUER',
        }),
      };
      const target = {
        label: 'iOS TestFlight',
        platform: 'ios',
        artifacts: ['native-output/*.ipa'],
        kind: 'ipa',
        ...(fixture.autoUpload ? { autoUpload: true } : {}),
      };
      const config = ipaReleaseConfig({ 'ios-testflight': target }, projectRoot);
      let started;
      try {
        const protectedCommit = initializeReleaseRepository(projectRoot);
        if (fixture.branch && fixture.branch !== 'master') {
          releaseGit(projectRoot, ['checkout', '-b', fixture.branch]);
        }
        if (fixture.unmerged) {
          writeFileSync(join(projectRoot, 'ship-only.txt'), 'not merged\n', 'utf8');
          releaseGit(projectRoot, ['add', '--', 'ship-only.txt']);
          releaseGit(projectRoot, ['commit', '-m', 'unmerged ship commit']);
        }
        if (fixture.detached) {
          releaseGit(projectRoot, ['checkout', '--detach', protectedCommit]);
        }
        const iosFastlane = {
          generateIosFastfile,
          async runIosFastlaneUpload(root, lane, _env, callbacks) {
            calls.push({ lane, timeoutMs: callbacks.timeoutMs });
            if (lane === 'orbit_testflight' && fixture.expectedLane !== 'orbit_testflight') {
              throw new Error('TEST_LIVE_UPLOAD_FORBIDDEN: unexpected TestFlight lane invocation');
            }
            if (lane === 'orbit_testflight') {
              assert.equal(Array.from(db.rows.values())[0]?.upload_outcome, 'upload-attempted');
            }
            if (fixture.fastlaneThrows) throw new Error('mocked Fastlane transport failure');
            mkdirSync(join(root, 'native-output'), { recursive: true });
            writeFileSync(join(root, 'native-output', 'App.ipa'), 'mock ipa artifact');
            return { exitCode: 0, stdout: 'mocked Fastlane success', stderr: '' };
          },
        };
        started = startReleaseBuild({
          project: slug,
          projectRoot,
          projectConfig: { mobile: { ios: iosConfig } },
          target: 'ios-testflight',
          uploadIntent: fixture.intent,
          config,
          db,
          getSecretFn: () => null,
          getActiveMobileBuildFn: () => null,
          iosFastlane,
        });
        assert.equal(started.ok, true);
        assert.equal(db.rows.get(Number(started.buildId)).upload_intent, fixture.intent);
        const row = await waitForTerminalRow(db, started.buildId);
        assert.equal(row.status, fixture.expectedStatus);
        assert.equal(row.upload_outcome, fixture.expectedOutcome);
        assert.match(row.upload_message, new RegExp(fixture.expectedMessage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        if (fixture.uploadLane === 'beta_magic') {
          let logText = '';
          for (let attempt = 0; attempt < 50; attempt += 1) {
            logText = readFileSync(started.logPath, 'utf8');
            if (logText.includes("upload lane 'beta_magic' is not supported")) break;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.match(logText, /upload lane 'beta_magic' is not supported/);
        }
        if (fixture.expectedLane) {
          assert.equal(calls.length, 1);
          assert.equal(calls[0].lane, fixture.expectedLane);
          assert.equal(calls[0].timeoutMs, fixture.expectedLane === 'orbit_testflight' ? 23_456 : 12_345);
        } else {
          assert.equal(calls.length, 0);
        }
      } finally {
        _activeReleaseBuildsForTests.delete(`${slug}:ios-testflight`);
        if (started?.logPath) rmSync(started.logPath, { force: true });
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });
  }
});

test('Dispatch kind ipa refuses to overlap a legacy Mobile Builds iOS build', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-dispatch-ipa-lock-'));
  const db = fakeBuildDb();
  try {
    initializeReleaseRepository(projectRoot);
    const result = startReleaseBuild({
      project: 'native-ios-lock',
      projectRoot,
      projectConfig: { mobile: { ios: {} } },
      target: 'testflight',
      config: ipaReleaseConfig(null, projectRoot),
      db,
      getActiveMobileBuildFn: () => ({ target: 'ios-release' }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 409);
    assert.equal(result.error, 'An iOS build is already running for this project.');
    assert.equal(db.rows.size, 0);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
