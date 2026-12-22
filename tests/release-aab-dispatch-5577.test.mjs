import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { once } from 'node:events';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import ZipStream from 'zip-stream';

import { resolveAndroidPackageName } from '../src/fastfile-gen.js';
import {
  ANDROID_AAB_MIN_UPLOAD_BYTES,
  resolveAndroidDispatchConfig,
  runAndroidPostBuildUpload,
  selectAndroidAabArtifact,
  verifyAndroidAabArtifact,
} from '../src/modules/android-upload.js';
import { startReleaseBuild, _activeReleaseBuildsForTests } from '../src/modules/build-runner.js';
import { normalizeReleaseConfig, validateEditableReleaseConfig } from '../src/modules/release-config.js';
import { validateReleaseBuildRequest } from '../src/routes/release.js';
import { approveLegacyReleaseCommandsForTest } from './helpers/release-typed-fixture.mjs';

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

function addZipEntry(archive, data, name) {
  return new Promise((resolve, reject) => {
    archive.entry(data, { name, store: true }, err => (err ? reject(err) : resolve()));
  });
}

async function writeAab(filePath, { expectedManifest = true, uploadSized = true } = {}) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const output = createWriteStream(filePath);
  const closed = once(output, 'close');
  const archive = new ZipStream({ store: true });
  archive.pipe(output);
  await addZipEntry(
    archive,
    Buffer.from('<manifest package="com.example.orbit"/>'),
    expectedManifest ? 'base/manifest/AndroidManifest.xml' : 'base/assets/not-a-manifest.txt',
  );
  if (uploadSized) await addZipEntry(archive, Buffer.alloc(ANDROID_AAB_MIN_UPLOAD_BYTES, 0x41), 'base/assets/padding.bin');
  archive.finalize();
  await closed;
}

function makeProjectRoot(prefix = 'orbit-aab-5577-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'aab-fixture', version: '1.0.0' }, null, 2)}\n`);
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { defaultConfig { applicationId "com.example.orbit" } }\n');
  writeFileSync(join(root, 'play-service-account.json'), '');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Release AAB Test',
    GIT_AUTHOR_EMAIL: 'release-aab@test.local',
    GIT_COMMITTER_NAME: 'Release AAB Test',
    GIT_COMMITTER_EMAIL: 'release-aab@test.local',
    GIT_TERMINAL_PROMPT: '0',
    MEMTRACE_PRECOMMIT: 'off',
  };
  execFileSync('git', ['init', '--initial-branch=master'], { cwd: root, env, stdio: 'ignore' });
  execFileSync('git', ['add', '--', 'package.json', 'android/app/build.gradle', 'play-service-account.json'], { cwd: root, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initialize AAB fixture'], { cwd: root, env, stdio: 'ignore' });
  return root;
}

function aabConfig(overrides = {}) {
  const target = {
    label: 'Android release',
    platform: 'android',
    buildCommand: 'node -e "process.exit(0)"',
    artifacts: ['dist/*.aab', 'dist/*.apk'],
    kind: 'aab',
    autoUpload: true,
    uploadLane: 'internal',
    uploadBranch: 'master',
    ...overrides,
  };
  const normalized = normalizeReleaseConfig({ displayName: 'Android App', targets: { android: target } });
  assert.equal(normalized.enabled, true, normalized.details?.join('\n'));
  return normalized.config;
}

function projectConfig(root, overrides = {}) {
  return {
    mobile: {
      android: {
        upload_lane: 'internal',
        upload_branch: 'master',
        upload_timeout_ms: 42_000,
        playstore_service_account_path: join(root, 'play-service-account.json'),
        ...overrides,
      },
    },
  };
}

async function waitForTerminalRow(db, buildId) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const row = db.rows.get(Number(buildId));
    const uploadTerminal = !row?.upload_intent || [
      'build-only-by-request',
      'build-only-by-safety-gate',
      'upload-completed',
      'upload-failed',
    ].includes(row?.upload_outcome);
    if (row?.status !== 'running' && uploadTerminal) return row;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return db.rows.get(Number(buildId));
}

async function waitForLogText(logPath, pattern) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    if (pattern.test(text)) return text;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
}

function forbiddenFastlane() {
  return {
    resolveAndroidPackageName,
    async runFastlaneUpload(_root, lane) {
      throw new Error(`TEST_LIVE_UPLOAD_FORBIDDEN: unmocked ${lane} lane invocation`);
    },
  };
}

test('AAB target schema keeps the exact uploadArtifact selector and Android intent defaults safely', () => {
  const target = {
    label: 'Android release', platform: 'android', buildCommand: 'npm run android:release',
    artifacts: ['dist/*.aab'], kind: 'aab', autoUpload: true,
    uploadLane: 'alpha', uploadBranch: 'release', uploadArtifact: 'dist/app-release.aab',
  };
  const normalized = normalizeReleaseConfig({ displayName: 'Android App', targets: { android: target } });
  assert.equal(normalized.enabled, true);
  assert.deepEqual(
    {
      autoUpload: normalized.config.targets.android.autoUpload,
      uploadLane: normalized.config.targets.android.uploadLane,
      uploadBranch: normalized.config.targets.android.uploadBranch,
      uploadArtifact: normalized.config.targets.android.uploadArtifact,
    },
    { autoUpload: true, uploadLane: 'alpha', uploadBranch: 'release', uploadArtifact: 'dist/app-release.aab' },
  );

  const invalid = validateEditableReleaseConfig({
    displayName: 'Android App',
    targets: { android: { ...target, uploadArtifact: 'dist/*.aab' } },
  });
  assert.equal(invalid.enabled, false);
  assert.ok(invalid.details.some(detail => detail.includes('exact project-relative artifact path')));

  const root = makeProjectRoot('orbit-aab-request-');
  try {
    writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({ schemaVersion: 2, displayName: 'Android App', targets: { android: target } }));
    const config = { projects: { fixture: { path: root } } };
    const omitted = validateReleaseBuildRequest({ config, project: 'fixture', target: 'android' });
    const unknown = validateReleaseBuildRequest({ config, project: 'fixture', target: 'android', uploadIntent: 'automatic' });
    const upload = validateReleaseBuildRequest({ config, project: 'fixture', target: 'android', uploadIntent: 'upload' });
    assert.equal(omitted.ok, false);
    assert.equal(unknown.ok, false);
    assert.equal(upload.ok, false);
    assert.equal(omitted.typedError, 'ambiguous_legacy_command');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AAB artifact selection never guesses, excludes APKs, and honors one exact selector', () => {
  const manifest = [
    { path: 'C:/fixture/app.apk', relativePath: 'dist/app.apk', size: 2_000_000, sha512: 'apk-hash' },
    { path: 'C:/fixture/app-one.aab', relativePath: 'dist/app-one.aab', size: 2_000_000, sha512: 'aab-one-hash' },
    { path: 'C:/fixture/app-two.aab', relativePath: 'dist/app-two.aab', size: 2_000_000, sha512: 'aab-two-hash' },
  ];
  assert.throws(() => selectAndroidAabArtifact([], {}), /none were found.*APK files are not eligible/i);
  assert.throws(() => selectAndroidAabArtifact(manifest, {}), /multiple \.aab artifacts.*will not guess/i);
  assert.equal(selectAndroidAabArtifact(manifest, { uploadArtifact: 'dist/app-two.aab' }).sha512, 'aab-two-hash');
});

test('built-in AAB verifier checks a real non-empty zip and required bundle manifest path', async () => {
  const root = makeProjectRoot('orbit-aab-verifier-');
  try {
    const validPath = join(root, 'dist', 'valid.aab');
    const invalidPath = join(root, 'dist', 'invalid.aab');
    await writeAab(validPath, { uploadSized: false });
    await writeAab(invalidPath, { expectedManifest: false, uploadSized: false });
    const valid = verifyAndroidAabArtifact([{ path: validPath, relativePath: 'dist/valid.aab' }]);
    const invalid = verifyAndroidAabArtifact([{ path: invalidPath, relativePath: 'dist/invalid.aab' }]);
    assert.equal(valid.passed, true);
    assert.match(valid.output, /Valid Android App Bundle zip/);
    assert.equal(invalid.passed, false);
    assert.match(invalid.output, /missing base\/manifest\/AndroidManifest\.xml/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verified single AAB runs the mocked internal upload with the real Dispatch env and independent state', async () => {
  const root = makeProjectRoot('orbit-aab-success-');
  const db = fakeBuildDb();
  const aabPath = join(root, 'dist', 'app-release.aab');
  const apkPath = join(root, 'dist', 'app-release.apk');
  await writeAab(aabPath);
  writeFileSync(apkPath, Buffer.alloc(ANDROID_AAB_MIN_UPLOAD_BYTES));
  const calls = [];
  const vaultKeyPath = join(root, 'play-service-account.json');
  const androidFastlane = {
    resolveAndroidPackageName,
    async runFastlaneUpload(projectRoot, lane, env, callbacks) {
      calls.push({ projectRoot, lane, env, callbacks });
      assert.equal(Array.from(db.rows.values())[0]?.upload_outcome, 'upload-attempted');
      callbacks.onStdoutLine(`using key ${env.ORBIT_PLAY_KEY_PATH}`);
      return { exitCode: 0, stdout: 'mock upload complete', stderr: '' };
    },
  };
  let started;
  try {
    started = startReleaseBuild({
      project: 'android-success', projectRoot: root, projectConfig: projectConfig(root),
      target: 'android', uploadIntent: 'upload', config: approveLegacyReleaseCommandsForTest(aabConfig(), root), db,
      getSecretFn: (service, project) => (service === 'playstore_service_account_path' && project === 'android-success' ? vaultKeyPath : null),
      androidFastlane,
    });
    assert.equal(started.ok, true);
    const lifecyclePromise = _activeReleaseBuildsForTests.get('android-success:android')?.promise;
    const row = await waitForTerminalRow(db, started.buildId);
    assert.equal(row.status, 'succeeded', existsSync(started.logPath) ? readFileSync(started.logPath, 'utf8') : 'missing log');
    assert.equal(row.verify_result, 'passed');
    assert.equal(row.upload_intent, 'upload');
    assert.equal(row.upload_outcome, 'upload-completed');
    const manifest = JSON.parse(row.artifact_manifest);
    assert.equal(manifest.length, 2);
    assert.equal(manifest.find(item => item.relativePath.endsWith('.aab')).sha512.length, 128);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].lane, 'internal');
    assert.equal(calls[0].env.ORBIT_AAB_PATH, aabPath);
    assert.equal(calls[0].env.ORBIT_PLAY_KEY_PATH, vaultKeyPath);
    assert.equal(calls[0].env.ORBIT_ANDROID_DIR, join(root, 'android'));
    assert.equal(calls[0].env.ORBIT_ANDROID_PACKAGE, 'com.example.orbit');
    assert.equal(calls[0].callbacks.timeoutMs, 42_000);
    await lifecyclePromise;
    const logText = await waitForLogText(started.logPath, /\[REDACTED\]/);
    assert.match(logText, /built-in AAB verifier passed/);
    assert.match(logText, /\[REDACTED\]/);
    assert.doesNotMatch(logText, new RegExp(vaultKeyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    _activeReleaseBuildsForTests.delete('android-success:android');
    if (started?.logPath && existsSync(started.logPath)) rmSync(started.logPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('zero or ambiguous AAB manifests fail verification clearly and never invoke upload', async (t) => {
  for (const fixture of [
    { name: 'zero AAB', files: [], error: /none were found/i },
    { name: 'multiple AAB', files: ['one.aab', 'two.aab'], error: /multiple \.aab artifacts.*will not guess/i },
  ]) {
    await t.test(fixture.name, async () => {
      const root = makeProjectRoot(`orbit-aab-${fixture.files.length}-`);
      const db = fakeBuildDb();
      mkdirSync(join(root, 'dist'), { recursive: true });
      writeFileSync(join(root, 'dist', 'companion.apk'), Buffer.alloc(ANDROID_AAB_MIN_UPLOAD_BYTES));
      for (const name of fixture.files) await writeAab(join(root, 'dist', name));
      const slug = `android-selection-${fixture.files.length}`;
      let started;
      try {
        started = startReleaseBuild({
          project: slug, projectRoot: root, projectConfig: projectConfig(root), target: 'android',
          uploadIntent: 'upload', config: approveLegacyReleaseCommandsForTest(aabConfig(), root), db, androidFastlane: forbiddenFastlane(),
          getSecretFn: () => { throw new Error('credential lookup must not run'); },
        });
        const row = await waitForTerminalRow(db, started.buildId);
        assert.equal(row.status, 'failed-verify');
        assert.equal(row.verify_result, 'failed');
        assert.match(row.verify_output, fixture.error);
        assert.equal(row.upload_outcome, 'build-only-by-safety-gate');
        assert.equal(JSON.parse(row.artifact_manifest).some(item => item.relativePath.endsWith('.apk')), true);
      } finally {
        _activeReleaseBuildsForTests.delete(`${slug}:android`);
        if (started?.logPath && existsSync(started.logPath)) rmSync(started.logPath, { force: true });
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('missing intent stays build-only and mocked upload failure fails the release while preserving its artifact', async (t) => {
  for (const fixture of [
    { name: 'missing intent', intent: undefined, outcome: 'build-only-by-request', adapterResult: null },
    { name: 'forced upload failure', intent: 'upload', outcome: 'upload-failed', adapterResult: { exitCode: 12, stderr: 'mocked failure' } },
  ]) {
    await t.test(fixture.name, async () => {
      const root = makeProjectRoot(`orbit-aab-state-${fixture.intent || 'missing'}-`);
      const db = fakeBuildDb();
      await writeAab(join(root, 'dist', 'app.aab'));
      let calls = 0;
      const androidFastlane = fixture.adapterResult
        ? {
          resolveAndroidPackageName,
          async runFastlaneUpload() { calls += 1; return fixture.adapterResult; },
        }
        : forbiddenFastlane();
      const slug = `android-state-${fixture.intent || 'missing'}`;
      let started;
      try {
        started = startReleaseBuild({
          project: slug, projectRoot: root, projectConfig: projectConfig(root), target: 'android',
          uploadIntent: fixture.intent, config: approveLegacyReleaseCommandsForTest(aabConfig(), root), db, androidFastlane, getSecretFn: () => null,
        });
        const row = await waitForTerminalRow(db, started.buildId);
        assert.equal(row.status, fixture.intent === 'upload' ? 'failed' : 'succeeded');
        assert.equal(row.upload_outcome, fixture.outcome);
        assert.equal(JSON.parse(row.artifact_manifest)[0].relativePath, 'dist/app.aab');
        if (fixture.intent === undefined) {
          assert.equal(row.upload_intent, 'build_only');
          assert.match(row.upload_message, /you chose Build only/);
          assert.equal(calls, 0);
        } else {
          assert.equal(calls, 1);
          assert.equal(row.upload_message, 'The Android app was built successfully, but the Play Store upload failed. The AAB is still available.');
        }
      } finally {
        _activeReleaseBuildsForTests.delete(`${slug}:android`);
        if (started?.logPath && existsSync(started.logPath)) rmSync(started.logPath, { force: true });
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('not-run/failed verification and invalid lanes stop before upload or credential loading', async (t) => {
  const root = makeProjectRoot('orbit-aab-gates-');
  const aabPath = join(root, 'dist', 'app.aab');
  await writeAab(aabPath);
  const manifest = [{ path: aabPath, relativePath: 'dist/app.aab', size: ANDROID_AAB_MIN_UPLOAD_BYTES + 1, sha512: 'existing-hash' }];
  try {
    for (const verifyResult of ['not-run', 'failed']) {
      await t.test(`verify_result ${verifyResult}`, async () => {
        let adapterCalls = 0;
        let outcome = null;
        const result = await runAndroidPostBuildUpload({
          buildId: `verify-${verifyResult}`, project: 'fixture', projectRoot: root,
          projectConfig: projectConfig(root), targetConfig: aabConfig().targets.android,
          uploadIntent: 'upload', verifyResult, artifactManifest: manifest,
          getSecretFn: () => { throw new Error('credential lookup must not run'); },
          androidFastlane: { resolveAndroidPackageName, async runFastlaneUpload() { adapterCalls += 1; } },
          persistUpload: fields => { outcome = fields.upload_outcome; },
          getUploadOutcome: () => outcome,
        });
        assert.equal(result.attempted, false);
        assert.equal(outcome, 'build-only-by-safety-gate');
        assert.equal(adapterCalls, 0);
      });
    }

    await t.test('invalid lane is rejected before credentials', async () => {
      let credentialCalls = 0;
      let packageCalls = 0;
      let adapterCalls = 0;
      let outcome = null;
      const targetConfig = { ...aabConfig().targets.android, uploadLane: 'production' };
      const result = await runAndroidPostBuildUpload({
        buildId: 'invalid-lane', project: 'fixture', projectRoot: root,
        projectConfig: { mobile: { android: { upload_branch: 'master' } } }, targetConfig,
        uploadIntent: 'upload', verifyResult: 'passed', artifactManifest: manifest,
        getSecretFn: () => { credentialCalls += 1; return null; },
        androidFastlane: {
          resolveAndroidPackageName() { packageCalls += 1; return 'com.example.orbit'; },
          async runFastlaneUpload() { adapterCalls += 1; },
        },
        persistUpload: fields => { outcome = fields.upload_outcome; },
        getUploadOutcome: () => outcome,
      });
      assert.equal(result.attempted, false);
      assert.match(result.error, /not supported/);
      assert.equal(outcome, 'upload-failed');
      assert.equal(credentialCalls, 0);
      assert.equal(packageCalls, 0);
      assert.equal(adapterCalls, 0);
    });

    await t.test('AAB size is rechecked immediately before upload', async () => {
      const smallPath = join(root, 'dist', 'small.aab');
      await writeAab(smallPath, { uploadSized: false });
      let outcome = null;
      let adapterCalls = 0;
      const result = await runAndroidPostBuildUpload({
        buildId: 'small-aab', project: 'fixture', projectRoot: root,
        projectConfig: projectConfig(root), targetConfig: { ...aabConfig().targets.android, uploadArtifact: 'dist/small.aab' },
        uploadIntent: 'upload', verifyResult: 'passed',
        artifactManifest: [{ path: smallPath, relativePath: 'dist/small.aab', size: ANDROID_AAB_MIN_UPLOAD_BYTES + 50, sha512: 'stale-discovery-size' }],
        getSecretFn: () => null,
        androidFastlane: { resolveAndroidPackageName, async runFastlaneUpload() { adapterCalls += 1; } },
        persistUpload: fields => { outcome = fields.upload_outcome; },
        getUploadOutcome: () => outcome,
      });
      assert.equal(result.attempted, false);
      assert.match(result.error, new RegExp(`requires at least ${ANDROID_AAB_MIN_UPLOAD_BYTES} bytes`));
      assert.equal(outcome, 'upload-failed');
      assert.equal(adapterCalls, 0);
    });

    await t.test('missing and nonexistent credentials remain distinct preflight errors', async () => {
      for (const fixture of [
        { buildId: 'missing-key', projectConfig: { mobile: { android: { upload_branch: 'master' } } }, error: /No Play Store service account key is configured/ },
        { buildId: 'missing-key-file', projectConfig: projectConfig(root, { playstore_service_account_path: join(root, 'absent-key.json') }), error: /key file does not exist/ },
      ]) {
        let outcome = null;
        const result = await runAndroidPostBuildUpload({
          buildId: fixture.buildId, project: 'fixture', projectRoot: root,
          projectConfig: fixture.projectConfig, targetConfig: aabConfig().targets.android,
          uploadIntent: 'upload', verifyResult: 'passed', artifactManifest: manifest,
          getSecretFn: () => null, androidFastlane: forbiddenFastlane(),
          persistUpload: fields => { outcome = fields.upload_outcome; },
          getUploadOutcome: () => outcome,
        });
        assert.equal(result.attempted, false);
        assert.match(result.error, fixture.error);
        assert.equal(outcome, 'upload-failed');
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two concurrent coordinators for one build ID produce only one upload attempt', async () => {
  const root = makeProjectRoot('orbit-aab-concurrency-');
  const aabPath = join(root, 'dist', 'app.aab');
  await writeAab(aabPath);
  const manifest = [{ path: aabPath, relativePath: 'dist/app.aab', size: ANDROID_AAB_MIN_UPLOAD_BYTES + 1, sha512: 'existing-hash' }];
  let outcome = null;
  let calls = 0;
  let releaseUpload;
  let markStarted;
  const uploadStarted = new Promise(resolve => { markStarted = resolve; });
  const holdUpload = new Promise(resolve => { releaseUpload = resolve; });
  const args = {
    buildId: 'same-build-5577', project: 'fixture', projectRoot: root,
    projectConfig: projectConfig(root), targetConfig: aabConfig().targets.android,
    uploadIntent: 'upload', verifyResult: 'passed', artifactManifest: manifest,
    getSecretFn: () => null,
    androidFastlane: {
      resolveAndroidPackageName,
      async runFastlaneUpload() {
        calls += 1;
        markStarted();
        await holdUpload;
        return { exitCode: 0 };
      },
    },
    persistUpload: fields => { outcome = fields.upload_outcome; },
    getUploadOutcome: () => outcome,
  };
  try {
    const first = runAndroidPostBuildUpload(args);
    await uploadStarted;
    const second = await runAndroidPostBuildUpload(args);
    assert.equal(second.duplicate, true);
    assert.equal(second.attempted, false);
    assert.equal(calls, 1);
    releaseUpload();
    const completed = await first;
    assert.equal(completed.outcome, 'upload-completed');
    assert.equal(calls, 1);
  } finally {
    releaseUpload?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Android config precedence, Fastfile env, and Dispatch UI expose the engine contract statically', () => {
  const resolved = resolveAndroidDispatchConfig({
    mobile: { android: { upload_lane: 'alpha', upload_branch: 'release', upload_timeout_ms: 99_000, auto_upload: false, play_developer_id: 'legacy-parity' } },
  }, { uploadLane: 'internal', uploadBranch: 'main' });
  assert.deepEqual(
    { lane: resolved.uploadLane, branch: resolved.uploadBranch, timeout: resolved.uploadTimeoutMs, disabled: resolved.autoUploadDisabled, developerId: resolved.developerId },
    { lane: 'alpha', branch: 'release', timeout: 99_000, disabled: true, developerId: 'legacy-parity' },
  );

  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  const fastfile = readFileSync(join(process.cwd(), 'src', 'fastfile-gen.js'), 'utf8');
  const androidUpload = readFileSync(join(process.cwd(), 'src', 'modules', 'android-upload.js'), 'utf8');
  assert.match(dashboard, /Build and upload to Play Store/);
  assert.match(dashboard, /Build and upload this Android release to the Play Store \$\{trackLabel\} track\?/);
  assert.match(dashboard, /confirmModal\(/);
  assert.match(dashboard, /lane\.config\?\.kind === 'aab'[\s\S]*?uploadIntent: uploadIntent \|\| 'build_only'/);
  assert.match(androidUpload, /The Android app was built successfully, but the Play Store upload failed\. The AAB is still available\./);
  assert.match(fastfile, /package_name: ENV\['ORBIT_ANDROID_PACKAGE'\]/);
  assert.doesNotMatch(fastfile, /package_name: ENV\['ORBIT_PLAY_PACKAGE_NAME'\]/);
});
