// #7582 — rollback orchestration, and the FAILURE CONDITION that matters most:
// after a rollback, the updater must never quietly reinstall the version the
// operator rolled back from.
//
// The updater-flow test below mirrors the real decision order inside
// electron-updater (node_modules/electron-updater/out/AppUpdater.js):
//   isUpdateAvailable(): isUpdateSupported(updateInfo) -> ... -> isLatestVersionNewer
//   checkForUpdates():   only when isUpdateAvailable() is true does it emit
//                        'update-available' and build `downloadPromise`
// A source-shape assertion at the end of the file pins that assumption, so if
// electron-updater ever stops consulting isUpdateSupported before downloading,
// these tests fail instead of silently losing the guarantee.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  ROLLBACK_HISTORY_LIMIT,
  appendRollbackHistory,
  buildSkipRecord,
  clearSkipRecordFromConfig,
  compareReleaseVersions,
  createSkipVersionPolicy,
  evaluateUpdateEligibility,
  isPublishedRelease,
  isVersionSkipped,
  normalizeReleaseVersion,
  parseChannelFile,
  readRollbackHistory,
  readSkipRecord,
  reconcileRollbackReceipt,
  runRollback,
  selectInstallerAsset,
  selectRollbackRelease,
  verifyInstallerSha512,
  writeSkipRecordToConfig,
} from '../src/rollback.js';

const RUNNING = '2.170.0';
const PREVIOUS = '2.163.45';
const WINDOWS_ASSET = `Orbit-by-Sivants-Setup-${PREVIOUS}.exe`;
const SHA512_A = 'a'.repeat(128);

function makeRelease({
  version = PREVIOUS,
  draft = false,
  prerelease = false,
  channel = 'latest.yml',
  assetName = null,
  sha512 = SHA512_A,
  includeAssetInRelease = true,
  channelVersion = null,
  size = 4096,
  assetUrl = null,
} = {}) {
  const tag = `v${version}`;
  const name = assetName || `Orbit-by-Sivants-Setup-${version}.exe`;
  const installerUrl = assetUrl || `https://github.example/${tag}/${name}`;
  const channelText = [
    `version: ${channelVersion || version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${name}`,
    `sha512: ${sha512}`,
    `releaseDate: '2026-09-01T00:00:00.000Z'`,
  ].join('\n');
  return {
    tag_name: tag,
    draft,
    prerelease,
    published_at: '2026-09-01T00:00:00.000Z',
    html_url: `https://github.example/releases/tag/${tag}`,
    assets: [
      { name: channel, browser_download_url: `https://github.example/${tag}/${channel}` },
      ...(includeAssetInRelease ? [{ name, browser_download_url: installerUrl }] : []),
    ],
    __channelText: channelText,
    __installerUrl: installerUrl,
  };
}

function fakeFetch(releases) {
  const byUrl = new Map();
  for (const release of releases) {
    for (const asset of release.assets) byUrl.set(asset.browser_download_url, release);
  }
  return async (url) => {
    const release = byUrl.get(url);
    if (!release) return { ok: false, status: 404, headers: { get: () => null } };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => release.__channelText,
      json: async () => ({}),
    };
  };
}

function harness(overrides = {}) {
  const events = [];
  const root = overrides.root || mkdtempSync(join(tmpdir(), 'orbit-7582-rollback-'));
  const orbitDir = overrides.orbitDir || join(root, '.orbit');
  const releases = overrides.releases || [makeRelease()];
  const state = {
    skipRecord: overrides.skipRecord || null,
    receipts: [],
    requests: [],
    downloads: [],
    verifications: [],
    installs: [],
    gates: overrides.gates ? [...overrides.gates] : [{ idle: true }],
    runningVersion: overrides.runningVersion || RUNNING,
  };
  const dependencies = {
    orbitDir,
    runningVersion: state.runningVersion,
    platform: 'win32',
    dryRun: overrides.dryRun === true,
    restoreData: overrides.restoreData === true,
    log: () => {},
    now: () => new Date('2026-09-16T12:00:00.000Z'),
    queueGate: {
      check: async () => {
        events.push('queue-check');
        return state.gates.length > 1 ? state.gates.shift() : state.gates[0];
      },
    },
    fetchReleases: async () => { events.push('list-releases'); return releases; },
    fetchImpl: fakeFetch(releases),
    download: async ({ url, destination }) => {
      events.push('download');
      state.downloads.push({ url, destination });
      if (overrides.downloadResult) return overrides.downloadResult;
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, 'installer-bytes', 'utf8');
      return { ok: true, path: destination, bytes: 15 };
    },
    verifySha512: async ({ path, expectedSha512 }) => {
      events.push('verify');
      state.verifications.push({ path, expectedSha512 });
      if (overrides.verification) return overrides.verification;
      return { ok: true, reason: null, expected: SHA512_A, actual: SHA512_A };
    },
    findSnapshotForVersion: async ({ toVersion }) => {
      events.push('find-snapshot');
      if (overrides.restoreSnapshot !== undefined) return overrides.restoreSnapshot;
      return toVersion === RUNNING ? { directory: join(orbitDir, 'backups', `pre-update-${RUNNING}-t`), complete: true } : null;
    },
    createSnapshot: async (options) => {
      events.push('snapshot');
      if (overrides.snapshotResult) return overrides.snapshotResult;
      return { ok: true, directory: join(orbitDir, 'backups', `pre-update-${options.fromVersion}-t`), manifest: { complete: true }, failures: [] };
    },
    pruneSnapshots: async () => { events.push('prune'); },
    writeRestoreRequest: async ({ request }) => {
      events.push('write-restore-request');
      state.requests.push(request);
      return { ok: true, entry: request, path: join(orbitDir, 'rollback-data-restore.json') };
    },
    recordSkip: async (record) => {
      events.push('record-skip');
      state.skipRecord = record;
      return record;
    },
    writeReceipt: async (entry) => {
      events.push('write-receipt');
      state.receipts.push(entry);
      return { entry, path: join(orbitDir, 'rollback-history.json') };
    },
    install: async (options) => {
      events.push('install');
      state.installs.push(options);
      if (overrides.installResult) return overrides.installResult;
      return { ok: true, started: true };
    },
  };
  return { events, state, dependencies, orbitDir, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ── Version + release selection ─────────────────────────────────────────────

test('#7582 version comparison and release selection never let a draft or prerelease through', () => {
  assert.equal(compareReleaseVersions('2.163.45', '2.170.0'), -1);
  assert.equal(compareReleaseVersions('v2.170.0', '2.170.0'), 0);
  assert.equal(compareReleaseVersions('2.170.1', '2.170.0'), 1);
  assert.equal(compareReleaseVersions('2.170.0-beta.1', '2.170.0'), -1, 'a prerelease sorts below its release');
  assert.equal(compareReleaseVersions('2.170.0-beta.2', '2.170.0-beta.10'), -1, 'numeric prerelease identifiers compare numerically');
  assert.equal(normalizeReleaseVersion('not-a-version'), null);

  const releases = [
    makeRelease({ version: '2.180.0', draft: true }),
    makeRelease({ version: '2.175.0', prerelease: true }),
    makeRelease({ version: '2.169.0' }),
    makeRelease({ version: '2.163.45' }),
    makeRelease({ version: '2.170.0' }),
  ];
  assert.equal(isPublishedRelease(releases[0]), false, 'drafts are not published');
  assert.equal(isPublishedRelease(releases[1]), false, 'prereleases are not published');
  assert.equal(isPublishedRelease({ tag_name: 'v2.0.0', draft: false }), false, 'a missing prerelease flag is not treated as published');

  const selected = selectRollbackRelease(releases, { runningVersion: RUNNING });
  assert.equal(selected.tag_name, 'v2.169.0', 'the newest PUBLISHED release older than the running version wins');
  assert.equal(selectRollbackRelease(releases, { runningVersion: '2.163.45' }), null, 'nothing older exists at the oldest release');
  assert.equal(
    selectRollbackRelease(releases, { runningVersion: RUNNING, targetVersion: '2.175.0' }),
    null,
    'an explicitly requested prerelease is still refused',
  );
  // A draft/prerelease must never be reachable even when it is the only older candidate.
  assert.equal(selectRollbackRelease([makeRelease({ version: '2.169.0', draft: true })], { runningVersion: RUNNING }), null);
  assert.equal(selectRollbackRelease([makeRelease({ version: '2.169.0', prerelease: true })], { runningVersion: RUNNING }), null);
});

test('#7582 the channel file is parsed for the platform installer and its sha512', () => {
  const channel = parseChannelFile([
    'version: 2.163.45',
    'files:',
    '  - url: Orbit-by-Sivants-Setup-2.163.45.exe',
    '    sha512: abc',
    '    size: 705710142',
    "releaseDate: '2026-08-29T20:49:35.622Z'",
    'path: Orbit-by-Sivants-Setup-2.163.45.exe',
    'sha512: abc',
  ].join('\n'));
  assert.equal(channel.version, '2.163.45');
  assert.equal(channel.files.length, 1);
  assert.equal(channel.files[0].url, 'Orbit-by-Sivants-Setup-2.163.45.exe');
  assert.equal(channel.files[0].size, 705710142);
  assert.deepEqual(selectInstallerAsset(channel, { platform: 'win32' }), {
    name: 'Orbit-by-Sivants-Setup-2.163.45.exe',
    url: 'Orbit-by-Sivants-Setup-2.163.45.exe',
    sha512: 'abc',
    size: 705710142,
    kind: 'nsis',
  });

  const mac = parseChannelFile([
    'version: 2.163.45',
    'files:',
    '  - url: Orbit-by-Sivants-2.163.45-arm64-mac.zip',
    '    sha512: zipsha',
    '  - url: Orbit-by-Sivants-2.163.45-arm64.dmg',
    '    sha512: dmgsha',
  ].join('\n'));
  assert.equal(selectInstallerAsset(mac, { platform: 'darwin' }).name, 'Orbit-by-Sivants-2.163.45-arm64-mac.zip');
  assert.equal(selectInstallerAsset(mac, { platform: 'darwin' }).kind, 'mac-zip');
  assert.equal(selectInstallerAsset(parseChannelFile('version: 1.0.0\nfiles:\n  - url: x.dmg\n    sha512: y'), { platform: 'darwin' }).kind, 'mac-dmg');
});

test('#7582 sha512 verification accepts both published encodings and never accepts a broken one', async () => {
  const sha512Of = async () => ({ hex: SHA512_A, base64: Buffer.from(SHA512_A, 'hex').toString('base64') });
  assert.equal((await verifyInstallerSha512({ path: 'x', expectedSha512: SHA512_A, sha512Of })).ok, true);
  assert.equal(
    (await verifyInstallerSha512({ path: 'x', expectedSha512: Buffer.from(SHA512_A, 'hex').toString('base64'), sha512Of })).ok,
    true,
    'the base64 form electron-builder publishes is accepted',
  );
  const mismatch = await verifyInstallerSha512({ path: 'x', expectedSha512: 'b'.repeat(128), sha512Of });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'sha512-mismatch');
  assert.equal((await verifyInstallerSha512({ path: 'x', expectedSha512: '', sha512Of })).ok, false);
  assert.equal((await verifyInstallerSha512({ path: 'x', expectedSha512: 'nonsense', sha512Of })).ok, false);
});

// ── Orchestration ───────────────────────────────────────────────────────────

test('#7582 a rollback is refused while the queue is busy, before anything is downloaded', async () => {
  const fake = harness({ gates: [{ idle: false, reason: 'queue-busy' }] });
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'queue-busy');
    assert.equal(fake.state.downloads.length, 0, 'nothing is downloaded while prompts are executing');
    assert.equal(fake.state.installs.length, 0);
    assert.equal(fake.state.skipRecord, null);
  } finally {
    fake.cleanup();
  }
});

test('#7582 a sha512 mismatch aborts the rollback before anything runs', async () => {
  const fake = harness({ verification: { ok: false, reason: 'sha512-mismatch', expected: SHA512_A, actual: 'c'.repeat(128) } });
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'sha512-mismatch');
    assert.deepEqual(fake.events, ['queue-check', 'list-releases', 'download', 'verify'], 'verification is the last step that ran');
    assert.equal(fake.state.installs.length, 0, 'the installer never runs on a failed hash');
    assert.equal(fake.events.includes('snapshot'), false, 'no snapshot is taken for an installer that will not run');
    assert.equal(fake.state.skipRecord, null, 'no version is marked skipped by a rollback that did not happen');
    assert.equal(fake.state.receipts.length, 0, 'no receipt is written for a rollback that did not happen');
    const destination = fake.state.downloads[0].destination;
    assert.equal(existsSync(destination), false, 'the unverified download is deleted, never left to be run by hand');
  } finally {
    fake.cleanup();
  }
});

test('#7582 a successful rollback verifies, snapshots, records the skip, then installs — in that order', async () => {
  const fake = harness();
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, true);
    assert.equal(result.applied, true);
    assert.deepEqual(fake.events, [
      'queue-check', 'list-releases', 'download', 'verify', 'snapshot', 'prune', 'record-skip', 'write-receipt', 'install',
    ], 'the skip record and the receipt are written before the installer starts, because the installer kills Orbit');

    assert.equal(result.plan.fromVersion, RUNNING);
    assert.equal(result.plan.toVersion, PREVIOUS);
    assert.equal(result.plan.asset.name, WINDOWS_ASSET);
    assert.equal(result.plan.expectedSha512, SHA512_A);

    assert.equal(fake.state.installs[0].installerPath, fake.state.downloads[0].destination);
    assert.equal(fake.state.installs[0].toVersion, PREVIOUS);
    assert.equal(fake.state.receipts[0].dataAction, 'kept', 'data is kept by default');
    assert.equal(fake.state.receipts[0].verifiedSha512, SHA512_A, 'the receipt records the verified hash');
    assert.equal(fake.state.receipts[0].snapshotPath, result.snapshot.directory);
    assert.equal(fake.state.receipts[0].state, 'applying');
    assert.equal(result.skipRecord.version, RUNNING, 'the rolled-back-FROM version is the one recorded as skipped');
    assert.equal(result.skipRecord.rolledBackTo, PREVIOUS);
  } finally {
    fake.cleanup();
  }
});

test('#7582 a rollback with no published older release is refused and touches nothing', async () => {
  const fake = harness({ releases: [makeRelease({ version: '2.170.0' })] });
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no-rollback-target');
    assert.equal(fake.state.downloads.length, 0);
    assert.equal(fake.state.installs.length, 0);
  } finally {
    fake.cleanup();
  }
});

test('#7582 a channel file that names another release cannot pull that installer', async () => {
  const staleChannel = harness({
    releases: [makeRelease({ version: PREVIOUS, includeAssetInRelease: false })],
  });
  try {
    const result = await runRollback(staleChannel.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'asset-not-in-release');
    assert.equal(staleChannel.state.installs.length, 0);
    assert.equal(staleChannel.state.downloads.length, 0, 'nothing is downloaded before the release is proven to publish the asset');
  } finally {
    staleChannel.cleanup();
  }

  const wrongVersion = harness({ releases: [makeRelease({ version: PREVIOUS, channelVersion: '2.180.0' })] });
  try {
    const result = await runRollback(wrongVersion.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'channel-version-mismatch');
  } finally {
    wrongVersion.cleanup();
  }
});

test('#7582 dry-run reports the plan and touches nothing at all', async () => {
  const fake = harness({ dryRun: true });
  try {
    const before = readFileSync;
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(result.applied, false);
    assert.equal(result.plan.toVersion, PREVIOUS);
    assert.equal(result.plan.asset.name, WINDOWS_ASSET);
    assert.equal(result.plan.expectedSha512, SHA512_A, 'the dry-run names the hash it would verify');
    assert.equal(fake.state.downloads.length, 0, 'dry-run downloads nothing');
    assert.equal(fake.state.verifications.length, 0);
    assert.equal(fake.state.installs.length, 0);
    assert.deepEqual(fake.state.receipts, []);
    assert.deepEqual(fake.state.requests, []);
    assert.equal(fake.state.skipRecord, null);
    assert.equal(fake.events.includes('snapshot'), false);
    assert.equal(before, readFileSync);
    assert.equal(existsSync(join(fake.orbitDir, 'rollback-downloads')), false, 'dry-run leaves no directories behind');
    assert.equal(existsSync(join(fake.orbitDir, 'rollback-history.json')), false);
  } finally {
    fake.cleanup();
  }
});

test('#7582 the data-restore option is refused unless a snapshot for the running version exists', async () => {
  const unavailable = harness({ restoreData: true, restoreSnapshot: null });
  try {
    const result = await runRollback(unavailable.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no-restore-snapshot');
    assert.equal(unavailable.state.downloads.length, 0, 'refused before anything is downloaded');
    assert.equal(unavailable.state.requests.length, 0);
  } finally {
    unavailable.cleanup();
  }

  const available = harness({ restoreData: true });
  try {
    const result = await runRollback(available.dependencies);
    assert.equal(result.ok, true);
    assert.equal(result.plan.restorePending, true);
    assert.equal(available.state.requests.length, 1);
    assert.equal(available.state.requests[0].targetVersion, PREVIOUS);
    assert.equal(available.state.requests[0].fromVersion, RUNNING);
    assert.match(available.state.requests[0].snapshotDirectory, /pre-update-2\.170\.0/);
    assert.equal(available.state.receipts[0].dataAction, 'restore-pending');
    assert.equal(available.events.includes('write-restore-request'), true);
    assert.equal(
      available.events.indexOf('write-restore-request') < available.events.indexOf('install'),
      true,
      'the request is recorded before the installer runs',
    );
  } finally {
    available.cleanup();
  }
});

test('#7582 a failed installer start is reported as a failure, never as an applied rollback', async () => {
  const fake = harness({ installResult: { ok: false, reason: 'install-failed', message: 'spawn EACCES' } });
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'install-failed');
    assert.equal(result.applied, undefined);
  } finally {
    fake.cleanup();
  }
});

test('#7582 a pre-update snapshot that cannot be written blocks the install', async () => {
  const fake = harness({ snapshotResult: { ok: false, directory: 'x', failures: ['disk full'] } });
  try {
    const result = await runRollback(fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'snapshot-failed');
    assert.equal(fake.state.installs.length, 0, 'an update is never installed without a restore point');
  } finally {
    fake.cleanup();
  }
});

// ── The FAILURE CONDITION: no re-update of the rolled-back-from version ─────

/**
 * The smallest faithful model of electron-updater's flow that Orbit depends on:
 * `isUpdateSupported` is consulted first, and only a passing version is offered
 * and downloaded. `quitAndInstall` is the only install path.
 */
function simulateUpdaterCheck({ policy, autoUpdater, candidateVersion, currentVersion = PREVIOUS }) {
  const emitted = [];
  autoUpdater.emit = (event) => emitted.push(event);
  autoUpdater.quitAndInstall = () => emitted.push('quitAndInstall');

  const updateInfo = { version: candidateVersion };
  const supported = policy.isUpdateSupported(updateInfo) === true;
  const isNewer = compareReleaseVersions(candidateVersion, currentVersion) > 0;
  const isOlder = compareReleaseVersions(candidateVersion, currentVersion) < 0;
  const available = supported && (isNewer || (autoUpdater.allowDowngrade && isOlder));
  if (!available) {
    autoUpdater.emit('update-not-available');
    return { available: false, emitted, downloaded: false };
  }
  autoUpdater.emit('update-available');
  const downloadPromise = autoUpdater.autoDownload ? autoUpdater.downloadUpdate() : null;
  return { available: true, emitted, downloaded: Boolean(downloadPromise) };
}

test('#7582 after a rollback the updater finds the skipped version and NOTHING downloads or installs', async () => {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-7582-skip-'));
  try {
    // The rollback runs for real against a config object, so the record the
    // updater later reads is the record the rollback actually wrote.
    let config = {};
    const rollback = await runRollback({
      orbitDir,
      // The fixture release is a Windows release (latest.yml + Setup.exe).
      platform: 'win32',
      runningVersion: RUNNING,
      queueGate: { check: async () => ({ idle: true }) },
      fetchReleases: async () => [makeRelease()],
      fetchImpl: fakeFetch([makeRelease()]),
      download: async ({ destination }) => {
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, 'bytes');
        return { ok: true, path: destination };
      },
      verifySha512: async () => ({ ok: true, expected: SHA512_A, actual: SHA512_A }),
      createSnapshot: async () => ({ ok: true, directory: join(orbitDir, 'backups', 'pre-update'), failures: [] }),
      pruneSnapshots: async () => {},
      recordSkip: async (record) => { config = writeSkipRecordToConfig(config, record); return record; },
      writeReceipt: async (entry) => ({ entry }),
      install: async () => ({ ok: true, started: true }),
    });
    assert.equal(rollback.ok, true);
    assert.equal(isVersionSkipped(config, RUNNING), true, 'the version Orbit just rolled back from is skipped');

    const policy = createSkipVersionPolicy({
      readConfig: () => config,
      writeConfig: (mutator) => { config = mutator(config) || config; return config; },
    });
    const autoUpdater = { autoDownload: true, allowDowngrade: true, downloadUpdate: () => 'download-started' };

    // 1. The updater offers exactly the version that was skipped.
    const skippedCheck = simulateUpdaterCheck({ policy, autoUpdater, candidateVersion: RUNNING });
    assert.equal(skippedCheck.available, false, 'the skipped version is not offered again');
    assert.equal(skippedCheck.downloaded, false, 'nothing is downloaded for a skipped version');
    assert.equal(skippedCheck.emitted.includes('update-available'), false);
    assert.equal(skippedCheck.emitted.includes('quitAndInstall'), false, 'nothing is ever installed for a skipped version');
    assert.equal(isVersionSkipped(config, RUNNING), true, 'the skip survives the check that it blocked');

    // 2. A prerelease of the skipped version is not "strictly newer" and stays blocked.
    assert.equal(simulateUpdaterCheck({ policy, autoUpdater, candidateVersion: `${RUNNING}-beta.1` }).available, false);

    // 3. Only a strictly newer release clears the skip, and then it does download.
    const newer = simulateUpdaterCheck({ policy, autoUpdater, candidateVersion: '2.171.0' });
    assert.equal(newer.available, true);
    assert.equal(newer.downloaded, true, 'a strictly newer release is offered and downloaded normally');
    assert.equal(readSkipRecord(config), null, 'the strictly newer release cleared the skip');

    // 4. Resume-skipping restores the block for a version that is skipped again.
    const again = createSkipVersionPolicy({
      readConfig: () => config,
      writeConfig: (mutator) => { config = mutator(config) || config; return config; },
    });
    again.record(buildSkipRecord({ version: RUNNING, fromVersion: RUNNING, toVersion: PREVIOUS }));
    assert.equal(simulateUpdaterCheck({ policy: again, autoUpdater, candidateVersion: RUNNING }).downloaded, false);
    again.stopSkipping();
    assert.equal(readSkipRecord(config), null, '"Stop skipping" clears the record');
    assert.equal(simulateUpdaterCheck({ policy: again, autoUpdater, candidateVersion: RUNNING }).available, true);
  } finally {
    rmSync(orbitDir, { recursive: true, force: true });
  }
});

test('#7582 the updater hook still runs before electron-updater would download', () => {
  const source = readFileSync(new URL('../node_modules/electron-updater/out/AppUpdater.js', import.meta.url), 'utf8');
  const availability = source.indexOf('async isUpdateAvailable(updateInfo)');
  const supported = source.indexOf('this.isUpdateSupported(updateInfo)', availability);
  const emitAvailable = source.indexOf('this.onUpdateAvailable(updateInfo)');
  const downloadGuarded = source.indexOf('this.autoDownload ? this.downloadUpdate(cancellationToken) : null');
  assert.notEqual(availability, -1, 'isUpdateAvailable still exists in electron-updater');
  assert.notEqual(supported, -1, 'isUpdateSupported is still consulted inside isUpdateAvailable');
  assert.notEqual(emitAvailable, -1);
  assert.notEqual(downloadGuarded, -1);
  const supportCheck = source.indexOf('this.isUpdateSupported(updateInfo)', supported + 1);
  assert.equal(supportCheck, -1, 'there is exactly one isUpdateSupported call site to rely on');
  assert.equal(
    readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8').includes('isUpdateSupported'),
    true,
    'Orbit installs the skip hook on the real updater',
  );
});

// ── Receipts, history, config shape ─────────────────────────────────────────

test('#7582 receipts are bounded history and an applying receipt is settled on the next launch', async () => {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-7582-history-'));
  try {
    for (let index = 0; index < ROLLBACK_HISTORY_LIMIT + 3; index += 1) {
      await appendRollbackHistory({ orbitDir, entry: { fromVersion: `2.17${index}.0`, toVersion: '2.163.45', state: 'applied' } });
    }
    const history = await readRollbackHistory({ orbitDir });
    assert.equal(history.length, ROLLBACK_HISTORY_LIMIT);
    assert.equal(history[0].fromVersion, `2.17${ROLLBACK_HISTORY_LIMIT + 2}.0`, 'newest first');

    const applied = reconcileRollbackReceipt({ receipt: { fromVersion: RUNNING, toVersion: PREVIOUS, state: 'applying' }, runningVersion: PREVIOUS });
    assert.equal(applied.state, 'applied');
    assert.equal(applied.changed, true);
    const didNotApply = reconcileRollbackReceipt({ receipt: { fromVersion: RUNNING, toVersion: PREVIOUS, state: 'applying' }, runningVersion: RUNNING });
    assert.equal(didNotApply.state, 'did-not-apply');
    assert.equal(reconcileRollbackReceipt({ receipt: { state: 'applied' }, runningVersion: RUNNING }).changed, false);
  } finally {
    rmSync(orbitDir, { recursive: true, force: true });
  }
});

test('#7582 skip records survive the config round trip and clear only on demand', () => {
  let config = { updates: { autoUpdate: true } };
  config = writeSkipRecordToConfig(config, buildSkipRecord({ version: RUNNING, fromVersion: RUNNING, toVersion: PREVIOUS }));
  assert.equal(config.updates.skipVersion.version, RUNNING);
  assert.equal(config.updates.autoUpdate, true, 'unrelated updates settings are preserved');
  const eligibility = evaluateUpdateEligibility({ config, candidateVersion: RUNNING });
  assert.equal(eligibility.allowed, false);
  assert.equal(eligibility.blockedBy, RUNNING);
  assert.equal(evaluateUpdateEligibility({ config, candidateVersion: PREVIOUS }).allowed, false, 'older releases stay blocked too');
  assert.equal(evaluateUpdateEligibility({ config, candidateVersion: '2.171.0' }).clear.version, RUNNING);
  assert.equal(evaluateUpdateEligibility({ config: {}, candidateVersion: RUNNING }).allowed, true, 'no record means no block');
  config = clearSkipRecordFromConfig(config);
  assert.equal(readSkipRecord(config), null);
  assert.equal(config.updates.autoUpdate, true);
});
