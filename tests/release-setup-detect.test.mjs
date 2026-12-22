import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { detectReleaseTargets, detectMobileBuildFacts, computeMobileBuilds, IOS_RELEASE_NOTE } from '../src/modules/release-detect.js';
import { writeReleaseConfig } from '../src/modules/release-config.js';
import { mountReleaseRoutes } from '../src/routes/release.js';

const repoRoot = process.cwd();
const testRoot = join(repoRoot, '.tmp', `release-setup-detect-${process.pid}`);

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeProject(name) {
  const root = join(testRoot, name);
  mkdirSync(root, { recursive: true });
  return root;
}

function makeCapacitorProject(name, { reactNative = false } = {}) {
  const root = makeProject(name);
  mkdirSync(join(root, 'android'), { recursive: true });
  mkdirSync(join(root, 'ios'), { recursive: true });
  mkdirSync(join(root, 'fastlane'), { recursive: true });
  writeFileSync(join(root, 'fastlane', 'Fastfile'), 'lane :beta do\nend\nlane :release do\nend\n', 'utf8');
  writeJson(join(root, 'package.json'), reactNative
    ? { scripts: { build: 'vite build' }, dependencies: { 'react-native': '1.0.0' } }
    : {
        scripts: {
          build: 'vite build',
          'dispatch:android-debug': 'npm run build && npx cap sync android && cd android && gradlew.bat assembleDebug',
          'dispatch:android-release-apk': 'npm run build && npx cap sync android && cd android && gradlew.bat assembleRelease',
          'dispatch:android-release-aab': 'npm run build && npx cap sync android && cd android && gradlew.bat bundleRelease',
        },
        dependencies: { '@capacitor/cli': '1.0.0' },
      });
  return root;
}

function mount(config) {
  const app = express();
  mountReleaseRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
  });
  return app.listen(0);
}

test('GET /release/detect/hereforit reports existing Android targets and new non-actionable iOS target', async () => {
  const root = makeCapacitorProject('hereforit');
  writeJson(join(root, 'orbit-release.json'), {
    targets: {
      'android-debug': { label: 'Debug APK', platform: 'win', buildCommand: 'npm run dispatch:android-debug', artifacts: ['android/app/build/outputs/apk/debug/app-debug.apk'], kind: 'apk' },
      'android-release-apk': { label: 'Release APK', platform: 'win', buildCommand: 'npm run dispatch:android-release-apk', artifacts: ['android/app/build/outputs/apk/release/app-release.apk'], kind: 'apk' },
      'android-release-aab': { label: 'Release AAB', platform: 'win', buildCommand: 'npm run dispatch:android-release-aab', artifacts: ['android/app/build/outputs/bundle/release/app-release.aab'], kind: 'aab' },
    },
  });

  const server = mount({ projects: { hereforit: { path: root, display_name: 'Here For It' } } });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const body = await fetch(`${base}/release/detect/hereforit`).then(res => res.json());
    assert.ok(Array.isArray(body.proposals), JSON.stringify(body));
    const byId = Object.fromEntries(body.proposals.map(entry => [entry.id, entry]));
    for (const id of ['android-debug', 'android-release-apk', 'android-release-aab']) {
      assert.equal(byId[id].status, 'existing');
      assert.equal(byId[id].proposal, null);
      assert.equal(byId[id].actionable, false);
    }
    assert.equal(byId['ios-release'].status, 'new');
    assert.equal(byId['ios-release'].confidence, 'low');
    assert.equal(byId['ios-release'].actionable, false);
    assert.equal(byId['ios-release'].note, IOS_RELEASE_NOTE);
    assert.deepEqual(body.flagged, []);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('GET /release/detect/orbit reports legacy desktop config as existing win-installer and mac-dmg', async () => {
  const root = makeProject('orbit-desktop');
  writeJson(join(root, 'package.json'), {
    scripts: {
      build: 'electron-builder',
      'dist:win': 'electron-builder --win',
      'dist:mac': 'electron-builder --mac --arm64',
    },
    devDependencies: { 'electron-builder': '25.1.8' },
    build: { appId: 'com.example.app' },
  });
  writeJson(join(root, 'orbit-release.json'), {
    displayName: 'Orbit by Sivants',
    platforms: {
      win: { buildCommand: 'npm run dist:win', artifacts: ['dist/*.exe', 'dist/latest.yml', 'dist/*.blockmap'] },
      mac: { buildCommand: 'npm run dist:mac', artifacts: ['dist/*.dmg', 'dist/latest-mac.yml'] },
    },
  });

  const server = mount({ projects: { orbit: { path: root, display_name: 'Orbit' } } });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const body = await fetch(`${base}/release/detect/orbit`).then(res => res.json());
    assert.ok(Array.isArray(body.proposals), JSON.stringify(body));
    const byId = Object.fromEntries(body.proposals.map(entry => [entry.id, entry]));
    assert.equal(byId['win-installer'].status, 'existing');
    assert.equal(byId['win-installer'].proposal, null);
    assert.equal(byId['mac-dmg'].status, 'existing');
    assert.equal(byId['mac-dmg'].proposal, null);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('detectReleaseTargets returns empty output for a project with zero release signals', () => {
  const root = makeProject('empty-signals');
  writeJson(join(root, 'package.json'), { scripts: { test: 'node test.js' } });
  assert.deepEqual(detectReleaseTargets(root), { proposals: [], flagged: [] });
});

test('detectReleaseTargets flags Cargo.toml-only projects without proposals', () => {
  const root = makeProject('cargo-only');
  writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "tauri-ish"\n', 'utf8');
  const result = detectReleaseTargets(root);
  assert.deepEqual(result.proposals, []);
  assert.deepEqual(result.flagged, [{
    code: 'rust_tauri_detected',
    message: "Rust project detected — Dispatch doesn't have a build template for this yet.",
  }]);
});

test('GET /release/detect/blc flags Capacitor with no native platforms and no proposals', async () => {
  const root = makeProject('blc');
  writeJson(join(root, 'package.json'), { dependencies: { '@capacitor/cli': '1.0.0' } });
  writeJson(join(root, 'capacitor.config.json'), { appId: 'com.example.blc', appName: 'BLC' });

  const server = mount({ projects: { blc: { path: root, display_name: 'BLC' } } });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const body = await fetch(`${base}/release/detect/blc`).then(res => res.json());
    assert.deepEqual(body.proposals, []);
    assert.deepEqual(body.flagged, [{
      code: 'capacitor_no_native_platforms',
      message: 'Capacitor detected, but no native platforms are set up yet. Run npx cap add android (or ios) in this project, then run setup again.',
    }]);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('detectReleaseTargets flags React Native with no native platform folders', () => {
  const root = makeProject('react-native-no-platforms');
  writeJson(join(root, 'package.json'), { dependencies: { 'react-native': '1.0.0' } });
  assert.deepEqual(detectReleaseTargets(root), {
    proposals: [],
    flagged: [{
      code: 'react_native_no_native_platforms',
      message: "React Native detected, but the native android/ and ios/ folders aren't present. Make sure the project has been fully checked out, then run setup again.",
    }],
  });
});

test('detectReleaseTargets flags Electron Builder with no package build config', () => {
  const root = makeProject('electron-no-dist-config');
  writeJson(join(root, 'package.json'), { devDependencies: { 'electron-builder': '25.1.8' } });
  assert.deepEqual(detectReleaseTargets(root), {
    proposals: [],
    flagged: [{
      code: 'electron_no_dist_config',
      message: "Electron Builder is installed, but this project doesn't have a build config in package.json yet.",
    }],
  });
});

test('POST /release/setup additively preserves publish, verifyCommand, displayName, and existing targets', async () => {
  const root = makeProject('setup-preserve');
  const existingTarget = {
    label: 'Windows installer',
    platform: 'win',
    buildCommand: 'npm run dist:win',
    artifacts: ['dist/*.exe'],
    kind: 'installer',
  };
  writeJson(join(root, 'orbit-release.json'), {
    displayName: 'Preserve App',
    targets: { 'win-installer': existingTarget },
    verifyCommand: 'npm run verify',
    publish: { provider: 'github', repo: 'owner/repo', draft: false },
  });

  const server = mount({ projects: { preserve: { path: root, display_name: 'Preserve App' } } });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const target = {
      label: 'Release AAB',
      platform: 'win',
      buildCommand: 'npm run dispatch:android-release-aab',
      artifacts: ['android/app/build/outputs/bundle/release/app-release.aab'],
      kind: 'aab',
    };
    const res = await fetch(`${base}/release/setup/preserve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [{ id: 'android-release-aab', target }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.displayName, 'Preserve App');
    assert.equal(body.config.verifyCommand, 'npm run verify');
    assert.deepEqual(body.config.publish, { provider: 'github', repo: 'owner/repo', draft: false });
    assert.deepEqual({
      label: body.config.targets['win-installer'].label,
      platform: body.config.targets['win-installer'].platform,
      buildCommand: body.config.targets['win-installer'].buildCommand,
      artifacts: body.config.targets['win-installer'].artifacts,
      kind: body.config.targets['win-installer'].kind,
    }, existingTarget);
    assert.equal(body.config.targets['win-installer'].commandStates.build.migrationStatus, 'edit_required');
    assert.deepEqual({
      label: body.config.targets['android-release-aab'].label,
      platform: body.config.targets['android-release-aab'].platform,
      buildCommand: body.config.targets['android-release-aab'].buildCommand,
      artifacts: body.config.targets['android-release-aab'].artifacts,
      kind: body.config.targets['android-release-aab'].kind,
    }, target);

    const raw = JSON.parse(readFileSync(join(root, 'orbit-release.json'), 'utf8'));
    assert.equal(raw.displayName, 'Preserve App');
    assert.deepEqual(raw.publish, { provider: 'github', repo: 'owner/repo', draft: false });
    assert.equal(raw.verifyCommand, 'npm run verify');
    assert.equal(raw.targets['win-installer'].buildCommand, existingTarget.buildCommand);
    assert.equal(raw.targets['win-installer'].commandRecords.build.migration.state, 'edit_required');
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('POST /release/setup rejects existing ids and leaves config content untouched', async () => {
  const root = makeProject('setup-collision');
  const configPath = join(root, 'orbit-release.json');
  writeJson(configPath, {
    displayName: 'Collision App',
    targets: {
      existing: {
        label: 'Existing',
        platform: 'win',
        buildCommand: 'npm run existing',
        artifacts: ['dist/existing.exe'],
        kind: 'installer',
      },
    },
  });
  const before = readFileSync(configPath, 'utf8');

  const server = mount({ projects: { collision: { path: root, display_name: 'Collision App' } } });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/release/setup/collision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targets: [{
          id: 'existing',
          target: { label: 'Overwrite', platform: 'win', buildCommand: 'npm run overwrite', artifacts: ['dist/overwrite.exe'], kind: 'installer' },
        }],
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error, "A target named 'existing' already exists. Setup will not overwrite existing build targets.");
    assert.equal(readFileSync(configPath, 'utf8'), before);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('writeReleaseConfig creates a minimal targets-only config when none exists', () => {
  const root = makeProject('setup-new-file');
  const target = {
    label: 'Debug APK',
    platform: 'win',
    buildCommand: 'npm run dispatch:android-debug',
    artifacts: ['android/app/build/outputs/apk/debug/app-debug.apk'],
    kind: 'apk',
  };
  const result = writeReleaseConfig(root, [{ id: 'android-debug', target }], { projectSlug: 'new-file' });
  assert.equal(result.enabled, true);
  assert.equal(existsSync(join(root, 'orbit-release.json')), true);
  const saved = JSON.parse(readFileSync(join(root, 'orbit-release.json'), 'utf8'));
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.targets['android-debug'].buildCommand, target.buildCommand);
  assert.deepEqual(saved.targets['android-debug'].artifacts, target.artifacts);
  assert.equal(saved.targets['android-debug'].commandRecords.build.migration.state, 'edit_required');
});

test('mobile detector facts match computeMobileBuilds-equivalent output for capacitor and react-native fixtures', () => {
  const hereForIt = makeCapacitorProject('mobile-hereforit');
  const reactNative = makeCapacitorProject('mobile-react-native', { reactNative: true });

  const capacitorFacts = detectMobileBuildFacts(hereForIt);
  const capacitorBuilds = computeMobileBuilds(hereForIt);
  assert.equal(capacitorFacts.framework, capacitorBuilds.android.framework);
  assert.equal(capacitorFacts.hasAndroid, capacitorBuilds.android.available);
  assert.equal(capacitorFacts.hasIos, capacitorBuilds.ios.available);
  assert.equal(capacitorFacts.fastlaneDetected, capacitorBuilds.fastlane.detected);
  assert.deepEqual(capacitorFacts.fastlaneLanes, capacitorBuilds.fastlane.lanes);
  assert.equal(capacitorBuilds.android.supported, true);
  assert.equal(capacitorBuilds.ios.supported, true);

  const rnFacts = detectMobileBuildFacts(reactNative);
  const rnBuilds = computeMobileBuilds(reactNative);
  assert.equal(rnFacts.framework, 'react-native');
  assert.equal(rnFacts.framework, rnBuilds.android.framework);
  assert.equal(rnBuilds.android.available, true);
  assert.equal(rnBuilds.ios.available, true);
  assert.equal(rnBuilds.android.supported, false);
  assert.equal(rnBuilds.ios.supported, false);
  assert.equal(rnBuilds.android.unsupportedReason, 'React Native builds not yet supported');
});
