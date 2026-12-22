import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { normalizeReleaseConfig, validateEditableReleaseConfig } from '../src/modules/release-config.js';
import { startReleaseBuild, redactBuildOutput, resolveSigningEnv, shouldAutoPublishTarget, _activeReleaseBuildsForTests } from '../src/modules/build-runner.js';
import { validateReleaseBuildRequest } from '../src/routes/release.js';
import { createReleaseExecSpec, releaseCommandAuthority } from '../src/modules/release-command.js';

function activeExecRecord(role, projectRoot, executable, args) {
  const authority = releaseCommandAuthority(projectRoot);
  return {
    recordVersion: 1,
    role,
    spec: createReleaseExecSpec({ executable, args, authority, label: `Test ${role}` }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: 'test',
      legacy: { original: null },
      originPlatform: authority.platform,
      reasonCodes: ['test_typed_direct'],
    },
  };
}

function baseConfig(extra = {}) {
  return {
    displayName: 'Test App',
    releaseNotesCommand: 'node -e "console.log(\'notes\')"',
    versionCommand: 'node -e "console.log(\'1.2.3\')"',
    publish: { provider: 'github', repo: 'owner/repo', draft: true },
    ...extra,
  };
}

function minimalTargetConfig(extra = {}) {
  return {
    targets: {
      win: {
        label: 'Windows installer',
        platform: 'win',
        buildCommand: 'node scripts/build.mjs',
        artifacts: ['dist/app.txt'],
        kind: 'installer',
      },
    },
    ...extra,
  };
}

test('normalizes legacy platform config into target config without requiring file edits', () => {
  const result = normalizeReleaseConfig(baseConfig({
    verifyCommand: 'node verify.js',
    platforms: {
      win: { buildCommand: 'npm run dist:win', artifacts: ['dist/*.exe'] },
      mac: { buildCommand: 'npm run dist:mac', artifacts: ['dist/*.dmg'] },
    },
  }));

  assert.equal(result.enabled, true);
  assert.deepEqual(Object.keys(result.config.targets), ['win', 'mac']);
  assert.deepEqual({
    label: result.config.targets.win.label,
    platform: result.config.targets.win.platform,
    buildCommand: result.config.targets.win.buildCommand,
    artifacts: result.config.targets.win.artifacts,
    kind: result.config.targets.win.kind,
  }, {
    label: 'Windows installer',
    platform: 'win',
    buildCommand: 'npm run dist:win',
    artifacts: ['dist/*.exe'],
    kind: 'installer',
  });
  assert.deepEqual({
    label: result.config.targets.mac.label,
    platform: result.config.targets.mac.platform,
    buildCommand: result.config.targets.mac.buildCommand,
    artifacts: result.config.targets.mac.artifacts,
    kind: result.config.targets.mac.kind,
  }, {
    label: 'macOS DMG',
    platform: 'mac',
    buildCommand: 'npm run dist:mac',
    artifacts: ['dist/*.dmg'],
    kind: 'dmg',
  });
  assert.equal(result.config.verifyCommand, 'node verify.js');
  assert.equal(Object.hasOwn(result.config, 'platforms'), false);
});

test('normalizes v2 targets and keeps per-target verifyCommand', () => {
  const result = normalizeReleaseConfig(baseConfig({
    targets: {
      'android-debug': {
        label: 'Debug APK',
        platform: 'win',
        buildCommand: 'npm run android:debug',
        artifacts: ['android/app/build/outputs/**/app-debug.apk'],
        kind: 'apk',
        verifyCommand: 'npm run verify:apk',
      },
      'android-release': {
        label: 'Release AAB',
        platform: 'win',
        buildCommand: 'npm run android:release',
        artifacts: ['android/app/build/outputs/**/*.aab'],
        kind: 'aab',
      },
    },
  }));

  assert.equal(result.enabled, true);
  assert.equal(result.config.targets['android-debug'].platform, 'win');
  assert.equal(result.config.targets['android-debug'].verifyCommand, 'npm run verify:apk');
  assert.equal(result.config.targets['android-release'].kind, 'aab');
  assert.equal(Object.hasOwn(result.config, 'verifyCommand'), false);
});

test('resolves each platform signing env map from its declared vault entries only', () => {
  const result = normalizeReleaseConfig(baseConfig({
    ...minimalTargetConfig({
      targets: {
        win: {
          label: 'Windows installer', platform: 'win', buildCommand: 'npm run dist:win',
          artifacts: ['dist/*.exe'], kind: 'installer',
        },
        mac: {
          label: 'macOS DMG', platform: 'mac', buildCommand: 'npm run dist:mac',
          artifacts: ['dist/*.dmg'], kind: 'dmg',
        },
      },
    }),
    signing: { win: { env: { SIGNING_TENANT: { vault: 'tenant-entry' }, SIGNING_SECRET: { vault: 'secret-entry' } } } },
  }));

  assert.equal(result.enabled, true);
  assert.deepEqual(result.config.signing, { win: { env: { SIGNING_TENANT: { vault: 'tenant-entry' }, SIGNING_SECRET: { vault: 'secret-entry' } } } });
  const vault = (name) => ({ 'tenant-entry': 'tenant-test', 'secret-entry': 'secret-test' }[name]);
  const signing = resolveSigningEnv({ targetConfig: result.config.targets.win, config: result.config, getSecretFn: vault });
  assert.deepEqual(Object.keys(signing.env), ['SIGNING_TENANT', 'SIGNING_SECRET']);
  assert.equal(Object.values(signing.env).every(Boolean), true);
  const secretMarker = 'secret-test';
  assert.equal(redactBuildOutput(`signing ${secretMarker}`, signing.secrets).includes(secretMarker), false);
  assert.equal(resolveSigningEnv({ targetConfig: result.config.targets.mac, config: result.config, getSecretFn: vault }).env, null);
  assert.equal(resolveSigningEnv({ targetConfig: result.config.targets.win, config: result.config, getSecretFn: () => null }).env, null);
});

test('preserves target-scoped draft auto-publish configuration', () => {
  const result = normalizeReleaseConfig(baseConfig({
    ...minimalTargetConfig(),
    publish: { provider: 'github', repo: 'owner/repo', draft: true, autoTargets: ['win', 'mac'] },
  }));

  assert.equal(result.enabled, true);
  assert.deepEqual(result.config.publish.autoTargets, ['win', 'mac']);
  assert.equal(shouldAutoPublishTarget(result.config, 'mac'), true);
  assert.equal(shouldAutoPublishTarget(result.config, 'win'), true);

  const editable = validateEditableReleaseConfig({
    displayName: 'Test App',
    targets: {
      mac: { label: 'macOS DMG', platform: 'mac', buildCommand: 'npm run release:mac', artifacts: ['dist/*.dmg'], kind: 'dmg' },
    },
    publish: { provider: 'github', repo: 'owner/repo', draft: true, autoTargets: ['win', 'mac'] },
  });
  assert.equal(editable.enabled, true);
  assert.deepEqual(editable.config.publish.autoTargets, ['win', 'mac']);
});

test('normalizes minimal targets-only config with registry display name and runtime fallbacks', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-release-minimal-'));
  const rows = new Map();
  const db = {
    prepare(sql) {
      if (/SELECT 1 FROM builds WHERE id = \?/i.test(sql)) {
        return { get: (id) => (rows.has(Number(id)) ? { 1: 1 } : undefined) };
      }
      if (/INSERT INTO builds/i.test(sql)) {
        return { run: (row) => rows.set(Number(row.id), { ...row, version: null, finished_at: null, status: 'running', artifact_manifest: '[]', verify_result: null, verify_output: null, release_notes_path: null, publish_state: 'none', publish_url: null }) };
      }
      if (/UPDATE builds SET/i.test(sql)) {
        return { run: ({ id, ...fields }) => rows.set(Number(id), { ...(rows.get(Number(id)) || {}), ...fields }) };
      }
      if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) {
        return { get: (id) => rows.get(Number(id)) || null };
      }
      throw new Error(`Unexpected SQL in fake db: ${sql}`);
    },
  };

  try {
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'hereforit', version: '4.5.6' }, null, 2), 'utf8');
    mkdirSync(join(projectRoot, 'scripts'), { recursive: true });
    writeFileSync(join(projectRoot, 'scripts', 'build.mjs'), `
      import { mkdirSync, writeFileSync } from 'node:fs';
      mkdirSync('dist', { recursive: true });
      writeFileSync('dist/app.txt', 'artifact');
    `, 'utf8');
    const result = normalizeReleaseConfig(minimalTargetConfig(), {
      projectMeta: { display_name: 'Here For It' },
      projectSlug: 'hereforit',
      projectRoot,
    });

    assert.equal(result.enabled, true);
    assert.equal(result.config.displayName, 'Here For It');
    assert.equal(Object.hasOwn(result.config, 'releaseNotesCommand'), false);
    assert.equal(Object.hasOwn(result.config, 'versionCommand'), false);
    // `node scripts/build.mjs` points at a script inside the project, so it migrates to a typed
    // exec command and the target is buildable without the operator editing anything.
    assert.equal(result.config.targets.win.commandStates.build.executable, true);

    // A command the classifier cannot express as native argv still fails closed at dispatch time.
    const ambiguous = normalizeReleaseConfig(minimalTargetConfig({
      targets: {
        win: {
          label: 'Windows installer',
          platform: 'win',
          buildCommand: 'mystery-tool --release',
          artifacts: ['dist/app.txt'],
          kind: 'installer',
        },
      },
    }), { projectMeta: { display_name: 'Here For It' }, projectSlug: 'hereforit', projectRoot });
    const refused = startReleaseBuild({
      project: 'hereforit',
      projectRoot,
      target: 'win',
      config: ambiguous.config,
      db,
      node: 'local',
      timeoutMs: 30_000,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'ambiguous_legacy_command');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('rejects mixed legacy and v2 config shapes', () => {
  const result = normalizeReleaseConfig(baseConfig({
    platforms: {
      win: { buildCommand: 'npm run dist:win', artifacts: ['dist/*.exe'] },
    },
    targets: {
      win: { label: 'Windows', platform: 'win', buildCommand: 'npm run dist:win', artifacts: ['dist/*.exe'], kind: 'installer' },
    },
  }));

  assert.equal(result.enabled, false);
  assert.match(result.details.join('\n'), /either targets or legacy platforms/);
});

test('platform alias resolves only when it maps to one normalized target', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-release-alias-'));
  try {
    const config = { projects: { app: { path: projectRoot } } };
    writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify(baseConfig({
      targets: {
        debug: { label: 'Debug APK', platform: 'win', buildCommand: 'npm run debug', artifacts: ['dist/debug.apk'], kind: 'apk' },
        release: { label: 'Release AAB', platform: 'win', buildCommand: 'npm run release', artifacts: ['dist/release.aab'], kind: 'aab' },
      },
    })), 'utf8');

    const ambiguous = validateReleaseBuildRequest({
      config,
      project: 'app',
      platform: 'win',
      timeoutMs: 1000,
    });
    assert.equal(ambiguous.ok, false);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('build without verifyCommand records not-run and target kind', {
}, async () => {
  const rows = new Map();
  const db = {
    prepare(sql) {
      if (/SELECT 1 FROM builds WHERE id = \?/i.test(sql)) {
        return { get: (id) => (rows.has(Number(id)) ? { 1: 1 } : undefined) };
      }
      if (/INSERT INTO builds/i.test(sql)) {
        return { run: (row) => rows.set(Number(row.id), { ...row, version: null, finished_at: null, status: 'running', artifact_manifest: '[]', verify_result: null, verify_output: null, release_notes_path: null, publish_state: 'none', publish_url: null }) };
      }
      if (/UPDATE builds SET/i.test(sql)) {
        return { run: ({ id, ...fields }) => rows.set(Number(id), { ...(rows.get(Number(id)) || {}), ...fields }) };
      }
      if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) {
        return { get: (id) => rows.get(Number(id)) || null };
      }
      throw new Error(`Unexpected SQL in fake db: ${sql}`);
    },
  };
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-release-build-'));
  const config = normalizeReleaseConfig(baseConfig({
    targets: {
      debug: {
        label: 'Debug APK',
        platform: 'win',
        buildCommand: 'node -e "require(\'fs\').mkdirSync(\'dist\',{recursive:true});require(\'fs\').writeFileSync(\'dist/out.apk\',\'ok\')"',
        artifacts: ['dist/*.apk'],
        kind: 'apk',
      },
    },
  }), { projectRoot }).config;
  config.targets.debug.commandRecords.build = activeExecRecord(
    'targetBuild',
    projectRoot,
    process.execPath,
    ['-e', "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/out.apk','ok')"],
  );
  config.targets.debug.commandRecords.verify = null;
  config.commandRecords.verify = null;
  config.commandRecords.version = null;
  config.commandRecords.releaseNotes = null;

  try {
    const started = startReleaseBuild({ project: 'fake', projectRoot, target: 'debug', config, db, node: 'local', timeoutMs: 30_000 });
    assert.equal(started.ok, true);
    for (let i = 0; i < 100; i += 1) {
      const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(started.buildId);
      if (row?.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(started.buildId);
    assert.equal(row.status, 'failed-verify');
    assert.equal(row.target, 'debug');
    assert.equal(row.kind, 'apk');
    assert.equal(row.verify_result, 'not-run');
    assert.equal(JSON.parse(row.artifact_manifest).length, 1);
  } finally {
    _activeReleaseBuildsForTests.delete('fake');
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('same-platform targets can start as independent builds', async () => {
  const rows = new Map();
  const db = {
    prepare(sql) {
      if (/SELECT 1 FROM builds WHERE id = \?/i.test(sql)) return { get: (id) => (rows.has(Number(id)) ? { 1: 1 } : undefined) };
      if (/INSERT INTO builds/i.test(sql)) return { run: (row) => rows.set(Number(row.id), { ...row, version: null, finished_at: null, status: 'running', artifact_manifest: '[]', verify_result: null, verify_output: null, release_notes_path: null, publish_state: 'none', publish_url: null }) };
      if (/UPDATE builds SET/i.test(sql)) return { run: ({ id, ...fields }) => rows.set(Number(id), { ...(rows.get(Number(id)) || {}), ...fields }) };
      if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) return { get: (id) => rows.get(Number(id)) || null };
      throw new Error(`Unexpected SQL in fake db: ${sql}`);
    },
  };
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-release-parallel-'));
  const config = normalizeReleaseConfig(baseConfig({
    targets: {
      debug: {
        label: 'Debug APK',
        platform: 'win',
        buildCommand: 'node -e "setTimeout(()=>{require(\'fs\').mkdirSync(\'dist\',{recursive:true});require(\'fs\').writeFileSync(\'dist/debug.apk\',\'ok\')},250)"',
        artifacts: ['dist/debug.apk'],
        kind: 'apk',
      },
      release: {
        label: 'Release AAB',
        platform: 'win',
        buildCommand: 'node -e "setTimeout(()=>{require(\'fs\').mkdirSync(\'dist\',{recursive:true});require(\'fs\').writeFileSync(\'dist/release.aab\',\'ok\')},250)"',
        artifacts: ['dist/release.aab'],
        kind: 'aab',
      },
    },
  }), { projectRoot }).config;
  config.targets.debug.commandRecords.build = activeExecRecord(
    'targetBuild',
    projectRoot,
    process.execPath,
    ['-e', "setTimeout(()=>{require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/debug.apk','ok')},250)"],
  );
  config.targets.release.commandRecords.build = activeExecRecord(
    'targetBuild',
    projectRoot,
    process.execPath,
    ['-e', "setTimeout(()=>{require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/release.aab','ok')},250)"],
  );
  config.targets.debug.commandRecords.verify = null;
  config.targets.release.commandRecords.verify = null;
  config.commandRecords.verify = null;
  config.commandRecords.version = null;
  config.commandRecords.releaseNotes = null;

  try {
    const first = startReleaseBuild({ project: 'same-platform', projectRoot, target: 'debug', config, db, node: 'local', timeoutMs: 30_000 });
    const second = startReleaseBuild({ project: 'same-platform', projectRoot, target: 'release', config, db, node: 'local', timeoutMs: 30_000 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.notEqual(first.buildId, second.buildId);
    for (let i = 0; i < 100; i += 1) {
      const running = [...rows.values()].filter(row => row.status === 'running').length;
      if (!running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(rows.get(Number(first.buildId)).target, 'debug');
    assert.equal(rows.get(Number(second.buildId)).target, 'release');
  } finally {
    _activeReleaseBuildsForTests.delete('same-platform:debug');
    _activeReleaseBuildsForTests.delete('same-platform:release');
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
