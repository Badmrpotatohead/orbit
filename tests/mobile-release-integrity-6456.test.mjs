import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import {
  cpSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import ZipStream from 'zip-stream';

import {
  assertVerifiedMobileUploadGate,
  resolveMobileReleaseContract,
  runMobileReleasePipeline,
} from '../src/mobile-release-pipeline.js';

function fixtureRoot(prefix = 'orbit-mobile-integrity-6456-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '0123456789abcdef0123456789abcdef01234567\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    version: '1.2.40',
    scripts: { build: 'fixture-web-build', 'cap-sync-ios': 'fixture-ios-prepare' },
    devDependencies: { '@capacitor/cli': '7.0.0' },
  }));
  writeFileSync(join(root, 'capacitor.config.json'), JSON.stringify({ webDir: 'dist' }));
  return root;
}

function addZipEntry(archive, data, name) {
  return new Promise((resolve, reject) => {
    archive.entry(data, { name, store: true }, error => (error ? reject(error) : resolve()));
  });
}

async function writeArtifact(filePath, entries) {
  mkdirSync(dirname(filePath), { recursive: true });
  const output = createWriteStream(filePath);
  const closed = once(output, 'close');
  const archive = new ZipStream({ store: true });
  archive.pipe(output);
  for (const [name, data] of Object.entries(entries)) await addZipEntry(archive, Buffer.from(data), name);
  archive.finalize();
  await closed;
}

function directoryEntries(root, prefix, mutate = null) {
  const entries = {};
  const visit = (current) => {
    for (const item of /** @type {import('node:fs').Dirent[]} */ (requireDirectory(current))) {
      const absolute = join(current, item.name);
      if (item.isDirectory()) visit(absolute);
      else {
        const name = `${prefix}${relative(root, absolute).replace(/\\/g, '/')}`;
        const content = readFileSync(absolute);
        entries[name] = mutate?.(name, content) ?? content;
      }
    }
  };
  visit(root);
  return entries;
}

function requireDirectory(path) {
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

function copyPreparedWeb(root, platform) {
  const destination = platform === 'ios'
    ? join(root, 'ios', 'App', 'App', 'public')
    : join(root, 'android', 'app', 'src', 'main', 'assets', 'public');
  rmSync(destination, { recursive: true, force: true });
  cpSync(join(root, 'dist'), destination, { recursive: true });
}

function fixtureRunner(root, platform, events, { prepare = true, prepareError = null } = {}) {
  return async (_command, options) => {
    events.push(options.label);
    if (options.label.endsWith('web build')) {
      mkdirSync(join(root, 'dist'), { recursive: true });
      writeFileSync(join(root, 'dist', 'index.js'), 'current-web-bundle');
      return;
    }
    if (options.label.endsWith('native preparation')) {
      if (prepareError) throw new Error(prepareError);
      if (prepare) copyPreparedWeb(root, platform);
    }
  };
}

function iosProject(root, sources = []) {
  const project = join(root, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  mkdirSync(dirname(project), { recursive: true });
  writeFileSync(project, `
/* Begin PBXSourcesBuildPhase section */
${sources.map(source => `${source} in Sources`).join('\n')}
/* End PBXSourcesBuildPhase section */
MARKETING_VERSION = 1.2.40;
CURRENT_PROJECT_VERSION = 29;
`);
}

test('preparation compatibility selects configured command, cap-sync script, then Capacitor default', () => {
  const root = fixtureRoot();
  try {
    assert.equal(resolveMobileReleaseContract({ projectRoot: root, platform: 'ios' }).preparationCommand, 'npm run cap-sync-ios');
    assert.equal(resolveMobileReleaseContract({
      projectRoot: root,
      platform: 'ios',
      projectConfig: { mobile: { ios: { release_integrity: { prepareCommand: 'node scripts/prepare-ios.mjs' } } } },
    }).preparationCommand, 'node scripts/prepare-ios.mjs');
    assert.equal(resolveMobileReleaseContract({ projectRoot: root, platform: 'android' }).preparationCommand, 'npx cap sync android');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stale generated web output fails closed before native build or upload', async () => {
  const root = fixtureRoot();
  const calls = [];
  try {
    mkdirSync(join(root, 'ios', 'App', 'App', 'public'), { recursive: true });
    writeFileSync(join(root, 'ios', 'App', 'App', 'public', 'index.js'), 'stale-web-bundle');
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root,
      runCommand: fixtureRunner(root, 'ios', calls, { prepare: false }),
      stamp: async () => calls.push('stamp'),
      buildArtifact: async () => { calls.push('build'); return join(root, 'never.ipa'); },
      shouldUpload: true,
      uploadArtifact: async () => calls.push('upload'),
    }), /Generated ios web assets is stale/);
    assert.deepEqual(calls, ['ios web build', 'ios native preparation', 'stamp']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HereForIt stale generated iOS bridge fixture is rejected despite current version and HealthKit profile capability', async () => {
  const root = fixtureRoot('hereforit-1436-');
  const calls = [];
  try {
    mkdirSync(join(root, 'native', 'ios'), { recursive: true });
    mkdirSync(join(root, 'ios', 'App', 'App'), { recursive: true });
    writeFileSync(join(root, 'native', 'ios', 'HealthSyncPlugin.swift'), 'current swift health bridge');
    writeFileSync(join(root, 'native', 'ios', 'HealthSyncPlugin.m'), 'current objective-c health bridge');
    writeFileSync(join(root, 'ios', 'App', 'App', 'HealthSyncPlugin.swift'), 'May 26 stale swift bridge');
    writeFileSync(join(root, 'ios', 'App', 'App', 'HealthSyncPlugin.m'), 'May 26 stale objective-c bridge');
    iosProject(root, ['HealthSyncPlugin.swift', 'HealthSyncPlugin.m']);
    const projectConfig = { mobile: { ios: { release_integrity: {
      nativeFiles: [
        { source: 'native/ios/HealthSyncPlugin.swift', destination: 'ios/App/App/HealthSyncPlugin.swift' },
        { source: 'native/ios/HealthSyncPlugin.m', destination: 'ios/App/App/HealthSyncPlugin.m' },
      ],
      entitlements: ['com.apple.developer.healthkit'],
      frameworks: ['HealthKit.framework'],
    } } } };
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root, projectConfig, version: '1.2.40', buildNumber: 29,
      runCommand: fixtureRunner(root, 'ios', calls),
      stamp: async () => calls.push('stamp-after-sync'),
      buildArtifact: async () => { calls.push('build'); return join(root, 'HereForIt.ipa'); },
      runInspectionCommand: async () => ({
        appEntitlements: '<plist></plist>',
        provisioningEntitlements: '<key>com.apple.developer.healthkit</key><true/>',
      }),
      shouldUpload: true,
      uploadArtifact: async () => calls.push('upload'),
    }), /HealthSyncPlugin\.swift.*stale/);
    assert.equal(calls.includes('build'), false);
    assert.equal(calls.includes('upload'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [extension, platform, destination] of [
  ['.swift', 'ios', 'ios/App/App/Bridge.swift'],
  ['.m', 'ios', 'ios/App/App/Bridge.m'],
  ['.kt', 'android', 'android/app/src/main/java/com/example/Bridge.kt'],
  ['.java', 'android', 'android/app/src/main/java/com/example/Bridge.java'],
]) {
  test(`declared stale ${extension} native source fails before upload`, async () => {
    const root = fixtureRoot();
    try {
      mkdirSync(join(root, 'native'), { recursive: true });
      mkdirSync(dirname(join(root, destination)), { recursive: true });
      writeFileSync(join(root, 'native', `Bridge${extension}`), 'canonical');
      writeFileSync(join(root, destination), 'stale');
      if (platform === 'ios') iosProject(root, [`Bridge${extension}`]);
      let uploaded = false;
      await assert.rejects(runMobileReleasePipeline({
        platform, projectRoot: root,
        projectConfig: { mobile: { [platform]: { release_integrity: { nativeFiles: [{ source: `native/Bridge${extension}`, destination }] } } } },
        runCommand: fixtureRunner(root, platform, []),
        stamp: async () => {},
        buildArtifact: async () => join(root, `artifact${platform === 'ios' ? '.ipa' : '.aab'}`),
        shouldUpload: true,
        uploadArtifact: async () => { uploaded = true; },
      }), /is stale/);
      assert.equal(uploaded, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('signed iOS app entitlement is required even when provisioning permits it', async () => {
  const root = fixtureRoot();
  const events = [];
  try {
    iosProject(root);
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root,
      projectConfig: { mobile: { ios: { release_integrity: { entitlements: ['com.apple.developer.healthkit'] } } } },
      runCommand: fixtureRunner(root, 'ios', events),
      stamp: async () => events.push('stamp'),
      buildArtifact: async () => {
        events.push('build');
        const artifact = join(root, 'HereForIt.ipa');
        await writeArtifact(artifact, directoryEntries(join(root, 'ios', 'App', 'App', 'public'), 'Payload/App.app/public/'));
        return artifact;
      },
      runInspectionCommand: async () => ({
        appEntitlements: '<plist><dict></dict></plist>',
        provisioningEntitlements: '<plist><dict><key>com.apple.developer.healthkit</key><true/></dict></plist>',
      }),
      shouldUpload: true,
      uploadArtifact: async () => events.push('upload'),
    }), /Signed iOS application is missing declared entitlement/);
    assert.equal(events.includes('upload'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('current version cannot hide a stale packaged web bundle and upload is never called', async () => {
  const root = fixtureRoot();
  let uploaded = false;
  try {
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { defaultConfig { versionName "1.2.40"; versionCode 29 } }');
    await assert.rejects(runMobileReleasePipeline({
      platform: 'android', projectRoot: root, version: '1.2.40', buildNumber: 29,
      runCommand: fixtureRunner(root, 'android', []),
      stamp: async () => {},
      buildArtifact: async () => {
        const artifact = join(root, 'stale-current-version.aab');
        const entries = directoryEntries(
          join(root, 'android', 'app', 'src', 'main', 'assets', 'public'),
          'base/assets/public/',
          (name, content) => (name.endsWith('/index.js') ? Buffer.from('May 26 stale packaged web') : content),
        );
        await writeArtifact(artifact, entries);
        return artifact;
      },
      runInspectionCommand: async () => ({ version: '1.2.40', buildNumber: '29' }),
      shouldUpload: true,
      uploadArtifact: async () => { uploaded = true; },
    }), /Packaged artifact is stale: web asset 'index\.js'/);
    assert.equal(uploaded, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('declared iOS bridge must survive into the final executable symbol table', async () => {
  const root = fixtureRoot();
  const events = [];
  try {
    mkdirSync(join(root, 'native'), { recursive: true });
    mkdirSync(join(root, 'ios', 'App', 'App'), { recursive: true });
    writeFileSync(join(root, 'native', 'HealthSyncPlugin.m'), 'bridge');
    writeFileSync(join(root, 'ios', 'App', 'App', 'HealthSyncPlugin.m'), 'bridge');
    iosProject(root, ['HealthSyncPlugin.m']);
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root,
      projectConfig: { mobile: { ios: { release_integrity: { nativeFiles: [{
        source: 'native/HealthSyncPlugin.m',
        destination: 'ios/App/App/HealthSyncPlugin.m',
        binarySymbols: ['OBJC_CLASS_$_HealthSyncPlugin'],
      }] } } } },
      runCommand: fixtureRunner(root, 'ios', events),
      stamp: async () => {},
      buildArtifact: async () => {
        const artifact = join(root, 'HereForIt.ipa');
        await writeArtifact(artifact, directoryEntries(join(root, 'ios', 'App', 'App', 'public'), 'Payload/App.app/public/'));
        return artifact;
      },
      runInspectionCommand: async () => ({
        appEntitlements: '<plist><dict></dict></plist>',
        provisioningEntitlements: '<plist><dict></dict></plist>',
        executableSymbols: '_main',
      }),
      shouldUpload: true,
      uploadArtifact: async () => events.push('upload'),
    }), /missing declared native bridge symbol/);
    assert.equal(events.includes('upload'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('declared iOS bridge absent from the Xcode Sources build phase fails before build', async () => {
  const root = fixtureRoot();
  let built = false;
  try {
    mkdirSync(join(root, 'native'), { recursive: true });
    mkdirSync(join(root, 'ios', 'App', 'App'), { recursive: true });
    writeFileSync(join(root, 'native', 'HealthSyncPlugin.swift'), 'current bridge');
    writeFileSync(join(root, 'ios', 'App', 'App', 'HealthSyncPlugin.swift'), 'current bridge');
    iosProject(root, []);
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root,
      projectConfig: { mobile: { ios: { release_integrity: { nativeFiles: [{
        source: 'native/HealthSyncPlugin.swift',
        destination: 'ios/App/App/HealthSyncPlugin.swift',
      }] } } } },
      runCommand: fixtureRunner(root, 'ios', []),
      stamp: async () => {},
      buildArtifact: async () => { built = true; return join(root, 'HereForIt.ipa'); },
    }), /absent from the Xcode Sources build phase/);
    assert.equal(built, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('successful Android release preserves order, provenance, current web assets, version, and verified upload gate', async () => {
  const root = fixtureRoot();
  const events = [];
  try {
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { defaultConfig { versionName "1.2.40"; versionCode 29 } }');
    const result = await runMobileReleasePipeline({
      platform: 'android', projectRoot: root, version: '1.2.40', buildNumber: 29,
      runCommand: fixtureRunner(root, 'android', events),
      stamp: async () => events.push('stamp-after-sync'),
      buildArtifact: async () => {
        events.push('build');
        const artifact = join(root, 'app-release.aab');
        const entries = directoryEntries(join(root, 'android', 'app', 'src', 'main', 'assets', 'public'), 'base/assets/public/');
        entries['base/manifest/AndroidManifest.xml'] = '<manifest />';
        await writeArtifact(artifact, entries);
        return artifact;
      },
      runInspectionCommand: async () => {
        events.push('inspect');
        return { version: '1.2.40', buildNumber: '29' };
      },
      shouldUpload: true,
      uploadArtifact: async ({ gate }) => {
        events.push('upload');
        assert.doesNotThrow(() => assertVerifiedMobileUploadGate(gate, 'android'));
      },
    });
    assert.deepEqual(events, ['android web build', 'android native preparation', 'stamp-after-sync', 'build', 'inspect', 'upload']);
    assert.equal(result.provenance.sourceCommit, '0123456789abcdef0123456789abcdef01234567');
    assert.match(result.webManifest.digest, /^[a-f0-9]{64}$/);
    assert.equal(result.verification.provenance.buildIdentity, result.provenance.buildIdentity);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('successful iOS release uploads the exact IPA path that passed canonical verification', async () => {
  const root = fixtureRoot('orbit-ios-verified-path-6476-');
  const events = [];
  let builtArtifact = null;
  let uploadedArtifact = null;
  try {
    iosProject(root);
    const result = await runMobileReleasePipeline({
      platform: 'ios', projectRoot: root,
      runCommand: fixtureRunner(root, 'ios', events),
      stamp: async () => events.push('stamp-after-sync'),
      buildArtifact: async () => {
        events.push('build');
        builtArtifact = join(root, 'ios', 'App', 'build', 'HereForIt.ipa');
        await writeArtifact(
          builtArtifact,
          directoryEntries(join(root, 'ios', 'App', 'App', 'public'), 'Payload/HereForIt.app/public/'),
        );
        return builtArtifact;
      },
      runInspectionCommand: async ({ artifactPath }) => {
        events.push('inspect');
        assert.equal(artifactPath, builtArtifact);
        return { appEntitlements: '', provisioningEntitlements: '' };
      },
      verifyProjectArtifact: async ({ artifactPath }) => {
        events.push('project-verify');
        assert.equal(artifactPath, builtArtifact);
      },
      shouldUpload: true,
      uploadArtifact: async ({ artifactPath, gate }) => {
        events.push('upload');
        assert.doesNotThrow(() => assertVerifiedMobileUploadGate(gate, 'ios'));
        assert.equal(gate.artifactPath, builtArtifact);
        uploadedArtifact = artifactPath;
      },
    });
    assert.equal(result.artifactPath, builtArtifact);
    assert.equal(uploadedArtifact, builtArtifact);
    assert.deepEqual(events, ['ios web build', 'ios native preparation', 'stamp-after-sync', 'build', 'inspect', 'project-verify', 'upload']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('signed IPA version mismatch blocks the TestFlight upload', async () => {
  const root = fixtureRoot('orbit-ios-version-mismatch-6484-');
  const events = [];
  try {
    iosProject(root);
    await assert.rejects(runMobileReleasePipeline({
      platform: 'ios', projectRoot: root, version: '1.2.41', buildNumber: 30,
      runCommand: fixtureRunner(root, 'ios', events),
      stamp: async () => events.push('stamp-after-sync'),
      buildArtifact: async () => {
        events.push('build');
        const artifact = join(root, 'HereForIt.ipa');
        await writeArtifact(
          artifact,
          directoryEntries(join(root, 'ios', 'App', 'App', 'public'), 'Payload/HereForIt.app/public/'),
        );
        return artifact;
      },
      runInspectionCommand: async () => {
        events.push('inspect');
        return {
          appEntitlements: '',
          provisioningEntitlements: '',
          version: '1.2.40',
          buildNumber: '29',
        };
      },
      shouldUpload: true,
      uploadArtifact: async () => events.push('upload'),
    }), /Artifact version '1\.2\.40' does not match requested release version '1\.2\.41'/);
    assert.equal(events.includes('upload'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('configured preparation failure prevents build and every upload operation', async () => {
  const root = fixtureRoot();
  const events = [];
  try {
    await assert.rejects(runMobileReleasePipeline({
      platform: 'android', projectRoot: root,
      projectConfig: { mobile: { android: { release_integrity: { prepareCommand: 'node scripts/native-prepare.mjs' } } } },
      runCommand: fixtureRunner(root, 'android', events, { prepareError: 'custom native preparation failed' }),
      buildArtifact: async () => { events.push('build'); return join(root, 'app.aab'); },
      shouldUpload: true,
      uploadArtifact: async () => events.push('upload'),
    }), /custom native preparation failed/);
    assert.deepEqual(events, ['android web build', 'android native preparation']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('generated Fastlane lanes separate release build from verified upload', () => {
  const fastfile = readFileSync(new URL('../src/fastfile-gen.js', import.meta.url), 'utf8');
  const legacyRunner = readFileSync(new URL('../src/build-runner.js', import.meta.url), 'utf8');
  const dispatchRunner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  assert.match(fastfile, /lane :orbit_build do[\s\S]*?build_app/);
  assert.match(fastfile, /lane :orbit_testflight do[\s\S]*?ipa: ENV\['ORBIT_IPA_PATH'\]/);
  const uploadLane = fastfile.match(/lane :orbit_testflight do([\s\S]*?)\n  end/)?.[1] || '';
  assert.doesNotMatch(uploadLane, /build_app/);
  assert.doesNotMatch(uploadLane, /skip_build_archive/);
  assert.match(fastfile, /assertVerifiedMobileUploadGate\(callbacks\.releaseGate, 'android'\)/);
  assert.match(fastfile, /assertVerifiedMobileUploadGate\(callbacks\.releaseGate, 'ios'\)/);
  assert.match(legacyRunner, /runMobileReleasePipeline\(\{/);
  assert.match(dispatchRunner, /runMobileReleasePipeline\(\{/);
  assert.match(dispatchRunner, /releaseGate,/);
});
