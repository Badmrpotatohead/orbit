import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

import {
  aggregateReleaseGroupPreflight,
  buildReleaseNodePreflight,
  runReleaseGroupPreflight,
} from '../src/modules/release-version-preflight.js';
import { verifyReleaseVersionCommitReachable } from '../src/modules/release-provenance.js';

const COMMIT = 'a'.repeat(40);
const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');

mkdirSync(SCRATCH_ROOT, { recursive: true });

function androidProject(version = '1.2.44', buildNumber = 22) {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'orbit-android-preflight-'));
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }), 'utf8');
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), `android { defaultConfig { versionName "${version}"; versionCode ${buildNumber} } }\n`, 'utf8');
  return root;
}

function iosProject(version = '1.2.44', buildNumber = 30, bumpScript = false) {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'orbit-ios-preflight-'));
  const xcode = join(root, 'ios', 'App', 'App.xcodeproj');
  mkdirSync(xcode, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }), 'utf8');
  writeFileSync(join(xcode, 'project.pbxproj'), `MARKETING_VERSION = ${version};\nCURRENT_PROJECT_VERSION = ${buildNumber};\n`, 'utf8');
  if (bumpScript) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'bump-ios-version.sh'), '#!/bin/sh\n', 'utf8');
  }
  return root;
}

function nodePreflight(options) {
  return buildReleaseNodePreflight({
    project: 'hereforit',
    intendedVersion: '1.2.44',
    versionCommit: COMMIT,
    releaseTag: 'v1.2.44',
    releaseConfig: {},
    verifyVersionCommit: async ({ commit, version, tag }) => ({
      ok: commit === COMMIT && version === '1.2.44' && tag === 'v1.2.44',
      reason: `Version ${version} is recorded by commit ${commit.slice(0, 12)} and reachable on this node.`,
    }),
    ...options,
  });
}

test('matching Android and iOS native values pass after the other node is queried', async () => {
  const androidRoot = androidProject();
  const iosRoot = iosProject();
  let remoteQueries = 0;
  try {
    const android = await nodePreflight({
      projectRoot: androidRoot,
      target: 'android-release-aab',
      targetConfig: { kind: 'aab', platform: 'win' },
      nodeId: 'local',
      nodeLabel: 'Windows PC',
      getRecordedBuildNumber: () => 21,
    });
    const ios = await nodePreflight({
      projectRoot: iosRoot,
      target: 'ios-release',
      targetConfig: { kind: 'ipa', platform: 'mac' },
      nodeId: 'mac-1',
      nodeLabel: 'Build Mac',
      getRecordedBuildNumber: () => 29,
    });
    const result = await runReleaseGroupPreflight({
      intendedVersion: '1.2.44',
      participants: [
        { target: 'android-release-aab', nodeId: 'local', nodeLabel: 'Windows PC', isLocal: true },
        { target: 'ios-release', nodeId: 'mac-1', nodeLabel: 'Build Mac' },
      ],
      inspectLocal: async () => android,
      inspectRemote: async () => { remoteQueries += 1; return ios; },
    });
    assert.equal(remoteQueries, 1, 'the remote participant must be queried');
    assert.equal(result.ok, true, result.error);
    assert.equal(result.reports.length, 2);
    assert.ok(result.checks.filter(check => check.key.endsWith(':version-record')).every(check => check.pass));
  } finally {
    rmSync(androidRoot, { recursive: true, force: true });
    rmSync(iosRoot, { recursive: true, force: true });
  }
});

test('a cross-node version mismatch blocks and reports both nodes actual values plus remediation', async () => {
  const androidRoot = androidProject('1.2.44', 22);
  const iosRoot = iosProject('1.2.40', 30, true);
  try {
    const android = await nodePreflight({
      projectRoot: androidRoot,
      target: 'android-release-aab',
      targetConfig: { kind: 'aab', platform: 'win' },
      nodeId: 'local',
      nodeLabel: 'Windows PC',
      getRecordedBuildNumber: () => 21,
    });
    const ios = await nodePreflight({
      projectRoot: iosRoot,
      target: 'ios-release',
      targetConfig: { kind: 'ipa', platform: 'mac' },
      nodeId: 'mac-1',
      nodeLabel: 'Build Mac',
      getRecordedBuildNumber: () => 29,
    });
    const result = aggregateReleaseGroupPreflight([android, ios], '1.2.44');
    assert.equal(result.ok, false);
    assert.match(result.error, /Windows PC.*versionName=1\.2\.44/);
    assert.match(result.error, /Build Mac.*MARKETING_VERSION=1\.2\.40/);
    assert.match(result.error, /ios\/App\/App\.xcodeproj\/project\.pbxproj on Build Mac/);
    assert.match(result.error, /set it to 1\.2\.44/);
    assert.match(result.error, /scripts\/bump-ios-version\.sh 1\.2\.44/);
  } finally {
    rmSync(androidRoot, { recursive: true, force: true });
    rmSync(iosRoot, { recursive: true, force: true });
  }
});

test('an Android versionCode less than or equal to the recorded floor blocks without modifying the file', async () => {
  const root = androidProject('1.2.44', 21);
  const file = join(root, 'android', 'app', 'build.gradle');
  const before = readFileSync(file, 'utf8');
  try {
    const report = await nodePreflight({
      projectRoot: root,
      target: 'android-release-aab',
      targetConfig: { kind: 'aab', platform: 'win' },
      nodeId: 'local',
      nodeLabel: 'Windows PC',
      getRecordedBuildNumber: () => 21,
    });
    assert.equal(report.ok, false);
    assert.match(report.checks.find(check => check.key === 'native-build-number').reason, /versionCode is 21.*greater than.*21.*use at least 22/);
    assert.equal(readFileSync(file, 'utf8'), before, 'preflight must not edit native project files');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreachable participating node blocks instead of being treated as agreement', async () => {
  const result = await runReleaseGroupPreflight({
    intendedVersion: '1.2.44',
    participants: [{ target: 'ios-release', nodeId: 'mac-1', nodeLabel: 'Build Mac' }],
    inspectLocal: async () => { throw new Error('local should not be used'); },
    inspectRemote: async () => { throw new Error('relay timed out'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reports[0].reachable, false);
  assert.match(result.error, /Build Mac — unavailable/);
  assert.match(result.error, /could not be reached.*relay timed out/);
});

test('the shared version-record check verifies an annotated tag and its package version', async () => {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'orbit-version-record-'));
  try {
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
    git(['init']);
    git(['config', 'user.email', 'orbit-test@example.invalid']);
    git(['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'preflight-fixture', version: '1.2.44' }), 'utf8');
    git(['add', 'package.json']);
    git(['commit', '-m', 'record 1.2.44']);
    const commit = git(['rev-parse', 'HEAD']);
    git(['tag', '-a', 'v1.2.44', '-m', 'release 1.2.44']);
    const result = await verifyReleaseVersionCommitReachable(root, {
      tag: 'v1.2.44',
      commit,
      version: '1.2.44',
      fetch: false,
    });
    assert.equal(result.ok, true);
    assert.equal(result.commit, commit);
    await assert.rejects(
      verifyReleaseVersionCommitReachable(root, { tag: 'v1.2.44', commit, version: '1.2.45', fetch: false }),
      /records version 1\.2\.44, not 1\.2\.45/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the relay carries native preflight requests and responses instead of reading remote files locally', () => {
  const client = readFileSync(new URL('../src/modules/remote-build-client.js', import.meta.url), 'utf8');
  const relay = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  assert.match(client, /type: 'build:preflight:request'/);
  assert.match(client, /pendingPreflightRequests/);
  assert.match(relay, /case 'build:preflight:request'/);
  assert.match(relay, /case 'build:preflight:response'/);
  assert.match(server, /_handleRelayBuildPreflightRequest/);
  assert.match(server, /buildReleaseNodePreflight\(\{/);
  assert.match(server, /verifyReleaseVersionCommitReachable\(preflightProjectRoot/);
  assert.match(routes, /missing participating target\(s\)/);
  assert.match(routes, /isLocal: nodeId === 'local'/);
});
