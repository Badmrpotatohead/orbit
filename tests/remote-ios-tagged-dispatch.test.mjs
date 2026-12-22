import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import {
  _activeReleaseBuildsForTests,
  isTaggedMobileSourceRef,
  seedMobileReleaseEnvFiles,
  startReleaseBuild,
} from '../src/modules/build-runner.js';
import { captureBuildSourceSnapshotForTests } from '../src/modules/build-source-snapshot.js';
import { normalizeReleaseConfig } from '../src/modules/release-config.js';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Remote iOS Test',
  GIT_AUTHOR_EMAIL: 'remote-ios@test.local',
  GIT_COMMITTER_NAME: 'Remote iOS Test',
  GIT_COMMITTER_EMAIL: 'remote-ios@test.local',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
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
            status: row.status || 'running',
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
      if (/SELECT \*.*FROM builds WHERE id = \?/i.test(sql)) {
        return { get: id => rows.get(Number(id)) || null };
      }
      if (/FROM self_builds/i.test(sql)) {
        return { get: () => null, all: () => [], run: () => ({ changes: 0 }) };
      }
      if (/INTO self_builds|UPDATE self_builds/i.test(sql)) {
        return { run: () => ({ changes: 0 }) };
      }
      throw new Error(`Unexpected SQL in fake db: ${sql}`);
    },
  };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeStoredZip(filePath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  writeFileSync(filePath, Buffer.concat([...localParts, ...centralParts, eocd]));
}

function collectDirectoryZipEntries(dir, prefix) {
  const entries = {};
  const walk = (current) => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, item.name);
      if (item.isDirectory()) walk(full);
      else entries[`${prefix}${relative(dir, full).replace(/\\/g, '/')}`] = readFileSync(full);
    }
  };
  walk(dir);
  return entries;
}

function makeIpaReleaseConfig(projectRoot) {
  return normalizeReleaseConfig({
    displayName: 'Remote iOS App',
    targets: {
      'ios-ship': {
        label: 'iOS IPA',
        platform: 'ios',
        kind: 'ipa',
        autoUpload: true,
      },
    },
  }, { projectRoot }).config;
}

async function waitForTerminalRow(db, buildId) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const row = db.rows.get(Number(buildId));
    if (row && row.status !== 'preparing' && row.status !== 'running') return row;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return db.rows.get(Number(buildId));
}

test('isTaggedMobileSourceRef matches annotated release tags and pending refs only', () => {
  assert.equal(isTaggedMobileSourceRef('refs/tags/v1.2.81'), true);
  assert.equal(isTaggedMobileSourceRef('refs/orbit/release-pending/20261210-123456-abcdef'), true);
  assert.equal(isTaggedMobileSourceRef('HEAD'), false);
  assert.equal(isTaggedMobileSourceRef('refs/heads/master'), false);
  assert.equal(isTaggedMobileSourceRef('v1.2.81'), false);
  assert.equal(isTaggedMobileSourceRef('3518cbb1234567890abcdef1234567890abcdef1234567890abcdef1234567890'), false);
  assert.equal(isTaggedMobileSourceRef(''), false);
  assert.equal(isTaggedMobileSourceRef(null), false);
  assert.equal(isTaggedMobileSourceRef(undefined), false);
});

test('seedMobileReleaseEnvFiles copies untracked root env files without overwriting tracked ones or logging secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-mobile-env-seed-'));
  const canonicalRoot = join(root, 'canonical');
  const worktreeRoot = join(root, 'worktree');
  mkdirSync(canonicalRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  try {
    writeFileSync(join(canonicalRoot, '.env'), 'VITE_PUBLIC=canonical\n', 'utf8');
    writeFileSync(join(worktreeRoot, '.env'), 'VITE_PUBLIC=git-tracked\n', 'utf8');
    writeFileSync(join(canonicalRoot, '.env.local'), 'VITE_MOBILE_ENV_FIXTURE=fixture_local_only_value\n', 'utf8');
    writeFileSync(join(canonicalRoot, '.env.production.local'), 'VITE_PROD_FLAG=true\n', 'utf8');
    writeFileSync(join(canonicalRoot, '.env.unrelated'), 'SHOULD_NOT_COPY=1\n', 'utf8');

    const chunks = [];
    const fakeLog = { write: chunk => chunks.push(String(chunk)) };
    const result = seedMobileReleaseEnvFiles({
      canonicalRoot,
      worktreeRoot,
      log: fakeLog,
    });

    assert.equal(result.seeded, 2);
    assert.deepEqual(result.files, ['.env.local', '.env.production.local']);
    assert.equal(readFileSync(join(worktreeRoot, '.env'), 'utf8'), 'VITE_PUBLIC=git-tracked\n');
    assert.equal(readFileSync(join(worktreeRoot, '.env.local'), 'utf8'), 'VITE_MOBILE_ENV_FIXTURE=fixture_local_only_value\n');
    assert.equal(lstatSync(join(worktreeRoot, '.env.local')).isFile(), true);
    assert.equal(lstatSync(join(worktreeRoot, '.env.local')).isSymbolicLink(), false);
    assert.equal(existsSync(join(worktreeRoot, '.env.unrelated')), false);

    const logOutput = chunks.join('');
    assert.match(logOutput, /\.env\.local/);
    assert.doesNotMatch(logOutput, /fixture_local_only_value/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('seedMobileReleaseEnvFiles skips symlinked env files', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-mobile-env-symlink-'));
  const canonicalRoot = join(root, 'canonical');
  const worktreeRoot = join(root, 'worktree');
  mkdirSync(canonicalRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  try {
    const externalTarget = join(root, 'outside-target.txt');
    writeFileSync(externalTarget, 'VITE_OUTSIDE_VALUE=skip\n', 'utf8');
    try {
      symlinkSync(externalTarget, join(canonicalRoot, '.env.local'));
    } catch {
      return;
    }
    const result = seedMobileReleaseEnvFiles({ canonicalRoot, worktreeRoot });
    assert.equal(result.seeded, 0);
    assert.equal(existsSync(join(worktreeRoot, '.env.local')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('remote tagged iOS dispatch routes to detached worktree with deps, env seeding, stale branch refresh, real git commit, and TestFlight authorization', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-remote-ios-tagged-'));
  const originRoot = join(sandbox, 'origin.git');
  const publisherRoot = join(sandbox, 'publisher');
  const projectRoot = join(sandbox, 'mac-builder');
  const releaseBuildRoot = join(sandbox, 'release-worktrees');
  const db = fakeBuildDb();
  let started;
  try {
    mkdirSync(originRoot, { recursive: true });
    runGit(originRoot, ['init', '--bare', '--initial-branch=master']);

    // Initial commit pushed to origin and cloned onto the remote Mac builder.
    mkdirSync(publisherRoot, { recursive: true });
    writeFileSync(join(publisherRoot, '.gitignore'), '.env.local\nnode_modules/\n', 'utf8');
    writeFileSync(join(publisherRoot, 'package.json'), JSON.stringify({
      name: 'remote-ios-fixture',
      version: '1.2.80',
    }, null, 2), 'utf8');

    runGit(publisherRoot, ['init', '--initial-branch=master']);
    runGit(publisherRoot, ['remote', 'add', 'origin', originRoot]);
    runGit(publisherRoot, ['add', '-A']);
    runGit(publisherRoot, ['commit', '-m', 'base 1.2.80']);
    runGit(publisherRoot, ['push', 'origin', 'master']);

    // Remote Mac builder starts one commit behind on local master.
    runGit(sandbox, ['clone', originRoot, projectRoot]);

    // Publisher commits and tags v1.2.81 on origin; Mac fetches ONLY the tag (like _handleRelayBuildSend).
    writeFileSync(join(publisherRoot, 'package.json'), JSON.stringify({
      name: 'remote-ios-fixture',
      version: '1.2.81',
    }, null, 2), 'utf8');
    runGit(publisherRoot, ['add', 'package.json']);
    runGit(publisherRoot, ['commit', '-m', 'release 1.2.81']);
    const releaseSha = runGit(publisherRoot, ['rev-parse', 'HEAD']).toLowerCase();
    runGit(publisherRoot, ['tag', '-a', 'v1.2.81', '-m', 'Release v1.2.81']);
    runGit(publisherRoot, ['push', 'origin', 'master', '--tags']);
    runGit(projectRoot, ['fetch', 'origin', 'tag', 'v1.2.81']);

    // Untracked local env file and ASC key file on the Mac builder.
    writeFileSync(join(projectRoot, '.env.local'), 'VITE_MOBILE_ENV_FIXTURE=fixture_mac_builder_value\n', 'utf8');
    const fakeAscKeyPath = join(sandbox, 'AuthKey_TEST123.p8');
    writeFileSync(fakeAscKeyPath, 'fixture-key-placeholder\n', 'utf8');

    let observedDepsWorktree = null;
    let observedEnvInWorktree = null;
    const observedLanes = [];

    started = startReleaseBuild({
      project: 'remote-ios-fixture',
      projectRoot,
      projectConfig: {
        apple_app_id: '123456789',
        mobile: { ios: { upload_branch: 'master', output_dir: 'native-output' } },
      },
      target: 'ios-ship',
      uploadIntent: 'testflight',
      sourceRef: 'refs/tags/v1.2.81',
      versionRecordCommit: null,
      isolatedSelfBuild: false,
      snapshotBuild: true,
      sourceSnapshot: null,
      releaseBuildRoot,
      config: makeIpaReleaseConfig(projectRoot),
      db,
      getSecretFn: key => ({
        appstore_key_id: 'TESTKEY123',
        appstore_issuer_id: '11111111-2222-3333-4444-555555555555',
        appstore_key_path: fakeAscKeyPath,
      }[key] || null),
      getActiveMobileBuildFn: () => null,
      installTaggedDependenciesFn: async ({ worktreePath, sourceCommit }) => {
        observedDepsWorktree = worktreePath;
        assert.equal(sourceCommit, releaseSha);
        const envFile = join(worktreePath, '.env.local');
        observedEnvInWorktree = existsSync(envFile) ? readFileSync(envFile, 'utf8') : null;
      },
      iosFastlane: {
        generateIosFastfile() {},
        async runIosFastlaneUpload(root, lane) {
          observedLanes.push(lane);
          assert.equal(root, observedDepsWorktree);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(started.ok, true);
    await started.promise;
    const row = db.rows.get(Number(started.buildId));
    const logText = readFileSync(started.logPath, 'utf8');

    assert.match(logText, /Preparing detached mobile release worktree from refs\/tags\/v1\.2\.81\./);
    assert.doesNotMatch(logText, /Preparing a copy of your current project\./);
    assert.ok(observedDepsWorktree, 'installTaggedDependenciesFn must run for remote tagged iOS releases');
    assert.equal(observedEnvInWorktree, 'VITE_MOBILE_ENV_FIXTURE=fixture_mac_builder_value\n');
    assert.equal(row.source_commit, releaseSha);
    assert.equal(row.version_commit, releaseSha);
    assert.equal(row.version, '1.2.81', `expected version 1.2.81, got ${row.version}\nstatus=${row.status}\n${logText}`);
    assert.deepEqual(observedLanes, ['orbit_testflight'], `unexpected lanes ${JSON.stringify(observedLanes)}\nstatus=${row.status}\n${logText}`);
    assert.equal(row.upload_outcome, 'upload-completed', `expected upload-completed, got ${row.upload_outcome}\n${logText}`);
    assert.match(logText, /Upload authorized: commit [0-9a-f]{40} is reachable from protected branch 'master'/);
    assert.match(logText, /Uploaded to TestFlight\./);
    assert.equal(existsSync(observedDepsWorktree), false, 'detached worktree must be cleaned up after build');
  } finally {
    _activeReleaseBuildsForTests.delete('remote-ios-fixture:ios-ship');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('remote tagged Capacitor iOS dispatch preserves tag version, runs web build with seeded env, and authorizes upload', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-remote-ios-cap-'));
  const originRoot = join(sandbox, 'origin.git');
  const publisherRoot = join(sandbox, 'publisher');
  const projectRoot = join(sandbox, 'mac-builder');
  const releaseBuildRoot = join(sandbox, 'release-worktrees');
  const db = fakeBuildDb();
  let started;
  try {
    mkdirSync(originRoot, { recursive: true });
    runGit(originRoot, ['init', '--bare', '--initial-branch=master']);

    mkdirSync(publisherRoot, { recursive: true });
    writeFileSync(join(publisherRoot, '.gitignore'), '.env.local\nnode_modules/\n', 'utf8');
    const buildScript = `node -e "const fs=require('fs');if(!fs.existsSync('.env.local'))process.exit(2);fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','ok')"`;
    const syncScript = `node -e "require('fs').cpSync('dist','ios/App/App/public',{recursive:true})"`;
    writeFileSync(join(publisherRoot, 'package.json'), JSON.stringify({
      name: 'remote-ios-cap-fixture',
      version: '1.2.81',
      scripts: { build: buildScript, 'cap-sync-ios': syncScript },
      dependencies: { '@capacitor/cli': '7.0.0' },
    }, null, 2), 'utf8');
    const fastlaneDir = join(publisherRoot, 'ios', 'App', 'fastlane');
    mkdirSync(fastlaneDir, { recursive: true });
    writeFileSync(join(fastlaneDir, 'Fastfile'), 'platform :ios do\n  lane :orbit_build do\n  end\n  lane :orbit_testflight do\n  end\nend\n', 'utf8');
    const xcodeprojDir = join(publisherRoot, 'ios', 'App', 'App.xcodeproj');
    mkdirSync(xcodeprojDir, { recursive: true });
    writeFileSync(join(xcodeprojDir, 'project.pbxproj'), 'MARKETING_VERSION = 1.2.80;\nCURRENT_PROJECT_VERSION = 104;\n', 'utf8');

    runGit(publisherRoot, ['init', '--initial-branch=master']);
    runGit(publisherRoot, ['remote', 'add', 'origin', originRoot]);
    runGit(publisherRoot, ['add', '-A']);
    runGit(publisherRoot, ['commit', '-m', 'release 1.2.81']);
    const releaseSha = runGit(publisherRoot, ['rev-parse', 'HEAD']).toLowerCase();
    runGit(publisherRoot, ['tag', '-a', 'v1.2.81', '-m', 'Release v1.2.81']);
    runGit(publisherRoot, ['push', 'origin', 'master', '--tags']);

    runGit(sandbox, ['clone', originRoot, projectRoot]);
    writeFileSync(join(projectRoot, '.env.local'), 'VITE_MOBILE_ENV_FIXTURE=fixture_cap_builder_value\n', 'utf8');
    const fakeAscKeyPath = join(sandbox, 'AuthKey_TEST123.p8');
    writeFileSync(fakeAscKeyPath, 'fixture-key-placeholder\n', 'utf8');

    let observedNumberingInput = null;
    const observedLanes = [];

    started = startReleaseBuild({
      project: 'remote-ios-cap-fixture',
      projectRoot,
      projectConfig: {
        apple_app_id: '123456789',
        mobile: { ios: { fastlane_dir: 'ios/App/fastlane', upload_branch: 'master' } },
      },
      target: 'ios-ship',
      uploadIntent: 'testflight',
      sourceRef: 'refs/tags/v1.2.81',
      versionRecordCommit: null,
      isolatedSelfBuild: false,
      snapshotBuild: true,
      sourceSnapshot: null,
      releaseBuildRoot,
      config: makeIpaReleaseConfig(projectRoot),
      db,
      getSecretFn: key => ({
        appstore_key_id: 'TESTKEY123',
        appstore_issuer_id: '11111111-2222-3333-4444-555555555555',
        appstore_key_path: fakeAscKeyPath,
      }[key] || null),
      getActiveMobileBuildFn: () => null,
      installTaggedDependenciesFn: async () => {},
      iosReleaseNumbering: async ({ requestedVersion, requestedBuildNumber }) => {
        observedNumberingInput = { requestedVersion, requestedBuildNumber };
        return {
          version: requestedVersion,
          buildNumber: requestedBuildNumber || 105,
          versionSource: 'user',
          buildNumberSource: 'auto',
          latestReleasedVersion: '1.2.80',
          latestUploadedBuildNumber: 104,
        };
      },
      iosFastlane: {
        generateIosFastfile() {},
        async runIosFastlaneUpload(root, lane, env = {}) {
          observedLanes.push(lane);
          if (lane === 'orbit_build' && env.ORBIT_IOS_OUTPUT_DIR) {
            mkdirSync(env.ORBIT_IOS_OUTPUT_DIR, { recursive: true });
            const entries = {
              ...collectDirectoryZipEntries(join(root, 'ios', 'App', 'App', 'public'), 'Payload/App.app/public/'),
              'Payload/App.app/Info.plist': `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>1.2.81</string><key>CFBundleVersion</key><string>105</string></dict></plist>`,
            };
            writeStoredZip(join(env.ORBIT_IOS_OUTPUT_DIR, 'App.ipa'), entries);
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(started.ok, true);
    await started.promise;
    const row = db.rows.get(Number(started.buildId));
    const logText = readFileSync(started.logPath, 'utf8');

    assert.equal(observedNumberingInput?.requestedVersion, '1.2.81');
    assert.equal(row.source_commit, releaseSha);
    assert.equal(row.version, '1.2.81', `expected version 1.2.81, got ${row.version}\nstatus=${row.status}\n${logText}`);
    assert.notEqual(row.upload_outcome, 'build-only-by-safety-gate', `upload gate must not refuse\n${logText}`);
    assert.ok(observedLanes.includes('orbit_build'), `orbit_build must run\n${logText}`);
    assert.doesNotMatch(logText, /source_commit_unresolved|source_commit_not_reachable|release_version_mismatch/);
  } finally {
    _activeReleaseBuildsForTests.delete('remote-ios-cap-fixture:ios-ship');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('private snapshot iOS build with sourceSnapshot still uses snapshot path', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-private-ios-snapshot-'));
  const projectRoot = join(sandbox, 'app');
  const db = fakeBuildDb();
  let started;
  try {
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({
      name: 'private-ios-fixture',
      version: '1.2.81',
      scripts: { build: 'exit 0', 'cap-sync-ios': 'exit 0' },
      dependencies: { '@capacitor/cli': '7.0.0' },
    }, null, 2), 'utf8');
    runGit(projectRoot, ['init', '--initial-branch=master']);
    runGit(projectRoot, ['add', '-A']);
    runGit(projectRoot, ['commit', '-m', 'init']);

    const privateSnapshot = captureBuildSourceSnapshotForTests(projectRoot);
    let taggedInstallerCalled = false;

    started = startReleaseBuild({
      project: 'private-ios-fixture',
      projectRoot,
      target: 'ios-ship',
      uploadIntent: 'build_only',
      sourceRef: 'refs/tags/v1.2.81',
      isolatedSelfBuild: false,
      snapshotBuild: true,
      sourceSnapshot: privateSnapshot,
      config: makeIpaReleaseConfig(projectRoot),
      db,
      getSecretFn: () => null,
      getActiveMobileBuildFn: () => null,
      installTaggedDependenciesFn: async () => {
        taggedInstallerCalled = true;
      },
    });

    assert.equal(started.ok, true);
    await waitForTerminalRow(db, started.buildId);
    const logText = readFileSync(started.logPath, 'utf8');
    assert.match(logText, /Preparing a copy of your current project\./);
    assert.equal(taggedInstallerCalled, false);
  } finally {
    _activeReleaseBuildsForTests.delete('private-ios-fixture:ios-ship');
    if (started?.logPath) rmSync(started.logPath, { force: true });
    rmSync(sandbox, { recursive: true, force: true });
  }
});
