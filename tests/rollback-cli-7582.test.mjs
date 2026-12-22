// #7582 — the CLI half of the rollback: `npm run rollback`.
//
// The CLI has to answer two questions before it can do anything, and both are
// answered by code that would otherwise only ever run in a packaged install:
//   - which version is installed (read out of app.asar — a source checkout is
//     not the running build), and
//   - is the queue idle (refuse while prompts are executing, exactly like the
//     panel path does).
// This file proves both, plus the static contract that ties the script, the
// package.json entry, the .cmd shortcut and the Start-menu shortcut together.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as asar from '@electron/asar';

import { installedAppAsarCandidates, readAsarFileBuffer, readPackagedAppVersion } from '../src/asar-package-version.js';
import { UPDATE_BUSY_STATUSES, evaluateQueueIdle, isBusyQueueStatus } from '../src/update-queue-gate.js';

const repoRoot = join(import.meta.dirname, '..');

// @electron/asar builds the archive through Electron's patched fs, which keeps
// the finished archive mapped for the life of the process — so on Windows a
// just-created .asar cannot be removed by this process (ENOTEMPTY, with or
// without original-fs). These tests therefore use ONE stable fixture root
// instead of a random directory per run: the archives are a few hundred bytes,
// they are reusable, and nothing random accumulates in %TEMP%.
const ASAR_FIXTURE_ROOT = join(tmpdir(), 'orbit-7582-asar-fixtures');

function fixtureRoot() {
  mkdirSync(ASAR_FIXTURE_ROOT, { recursive: true });
  return ASAR_FIXTURE_ROOT;
}

async function loadCli() {
  return import('../scripts/rollback-orbit.mjs');
}

test('#7582 the CLI reads the installed version out of a real app.asar', async () => {
  const root = fixtureRoot();
  const source = join(root, `app-${process.pid}`);
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'orbit', version: '2.170.0' }), 'utf8');
  writeFileSync(join(source, 'src', 'server.js'), 'export const x = 1;\n', 'utf8');
  const asarPath = join(root, `app-${process.pid}.asar`);
  await asar.createPackage(source, asarPath);

  assert.equal(readPackagedAppVersion(asarPath), '2.170.0');
  // The reader must agree byte-for-byte with @electron/asar's own extractor —
  // this is the whole reason the header layout is hand-parsed.
  assert.equal(
    readAsarFileBuffer(asarPath, 'package.json').toString('utf8'),
    asar.extractFile(asarPath, 'package.json').toString('utf8'),
  );

  // An asar with no version is a hard error, never a silent empty string.
  const broken = join(root, `broken-${process.pid}`);
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, 'package.json'), JSON.stringify({ name: 'orbit' }), 'utf8');
  const brokenAsar = join(root, `broken-${process.pid}.asar`);
  await asar.createPackage(broken, brokenAsar);
  assert.throws(() => readPackagedAppVersion(brokenAsar), /no version/);
  assert.throws(() => readPackagedAppVersion(join(root, 'missing.asar')));
});

test('#7582 the CLI resolves the running version from the install, then the checkout, and names its source', async () => {
  const { resolveRunningVersion } = await loadCli();
  const root = fixtureRoot();
  const installDir = join(root, `Orbit by Sivants-${process.pid}`);
  mkdirSync(join(installDir, 'resources', 'app'), { recursive: true });
  writeFileSync(join(installDir, 'resources', 'app', 'package.json'), JSON.stringify({ version: '2.169.0' }), 'utf8');
  await asar.createPackage(join(installDir, 'resources', 'app'), join(installDir, 'resources', 'app.asar'));

  const fromInstall = resolveRunningVersion({ installDir, env: {}, log: () => {} });
  assert.equal(fromInstall.version, '2.169.0');
  assert.match(fromInstall.source, /app\.asar$/);

  // The standard per-user location is tried before the all-users one.
  const candidates = installedAppAsarCandidates({
    platform: 'win32',
    env: { LOCALAPPDATA: join('C:', 'Users', 'x', 'AppData', 'Local'), ProgramFiles: join('C:', 'Program Files') },
  });
  assert.match(candidates[0], /Orbit by Sivants[/\\]resources[/\\]app\.asar$/);
  assert.match(candidates[0], /Programs/);
  assert.match(candidates[1], /Program Files/);
  assert.equal(installedAppAsarCandidates({ platform: 'darwin', env: {} })[0].includes('Orbit by Sivants.app'), true);

  const explicit = resolveRunningVersion({ override: 'v2.171.0', installDir, env: {}, log: () => {} });
  assert.equal(explicit.version, 'v2.171.0');
  assert.equal(explicit.source, '--from-version');

  // No install anywhere: the checkout's own package.json is the last resort,
  // and the returned source says so.
  const fromCheckout = resolveRunningVersion({ installDir: join(root, 'nowhere'), env: {}, log: () => {} });
  assert.equal(fromCheckout.version, JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version);
  assert.match(fromCheckout.source, /package\.json$/);
});

test('#7582 the CLI queue gate refuses while prompts execute and treats an unverifiable queue as busy', async () => {
  const { cliQueueGate } = await loadCli();
  const originalFetch = globalThis.fetch;
  const jsonResponse = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  try {
    globalThis.fetch = async () => jsonResponse({ items: [{ status: 'running' }] });
    const busy = await cliQueueGate({ log: () => {} });
    assert.equal(busy.idle, false);
    assert.equal(busy.reason, 'queue-busy');
    assert.equal(busy.count, 1);

    globalThis.fetch = async () => jsonResponse({ items: [{ status: 'completed' }, { status: 'failed' }] });
    assert.equal((await cliQueueGate({ log: () => {} })).idle, true);

    // Orbit not running: no server means no prompt can be executing.
    globalThis.fetch = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };
    const stopped = await cliQueueGate({ log: () => {} });
    assert.equal(stopped.idle, true);
    assert.equal(stopped.reason, 'server-not-running');

    // Reachable but unreadable: BUSY, never idle.
    globalThis.fetch = async () => jsonResponse({ error: 'no' }, 500);
    const unreadable = await cliQueueGate({ log: () => {} });
    assert.equal(unreadable.idle, false);
    assert.equal(unreadable.reason, 'queue-state-unavailable');

    // /queue/all unauthorized: fall back to health, which reports live sessions.
    globalThis.fetch = async (url) => (String(url).includes('/queue/all')
      ? jsonResponse({}, 401)
      : jsonResponse({ ok: true, queue_runner: { runningSessions: 2 } }));
    const healthBusy = await cliQueueGate({ log: () => {} });
    assert.equal(healthBusy.idle, false);
    assert.equal(healthBusy.reason, 'queue-busy');

    globalThis.fetch = async (url) => (String(url).includes('/queue/all')
      ? jsonResponse({}, 401)
      : jsonResponse({ ok: true, queue_runner: { runningSessions: 0 } }));
    assert.equal((await cliQueueGate({ log: () => {} })).idle, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('#7582 the CLI argument contract refuses to bypass the queue gate', async () => {
  const { parseArgs } = await loadCli();
  assert.deepEqual(parseArgs(['--dry-run']), {
    dryRun: true, yes: false, restoreData: false, to: null, fromVersion: null, installDir: null,
  });
  const full = parseArgs(['--yes', '--restore-data', '--to', '2.163.41', '--from-version', '2.163.45', '--install-dir', 'C:/app']);
  assert.equal(full.yes, true);
  assert.equal(full.restoreData, true);
  assert.equal(full.to, '2.163.41');
  assert.equal(full.fromVersion, '2.163.45');
  assert.equal(full.installDir, 'C:/app');
  assert.throws(() => parseArgs(['--force-queue-busy']), /never runs while prompts are executing/);
  assert.throws(() => parseArgs(['--nonsense']), /Unknown option/);
  assert.throws(() => parseArgs(['--to']), /requires a value/);
});

test('#7582 the busy-status vocabulary is one list for the app and the CLI', async () => {  // main.js must consume the shared list, not carry its own copy: a second copy
  // of a gate list is how the two get to disagree.
  const mainSource = readFileSync(join(repoRoot, 'electron', 'main.js'), 'utf8');
  // #7591 added evaluateRestartIdle alongside it; what matters is that main.js
  // imports its gate vocabulary from the shared module, not which names it takes.
  assert.match(mainSource, /import \{[^}]*\bevaluateQueueIdle\b[^}]*\} from '\.\.\/src\/update-queue-gate\.js'/);
  assert.doesNotMatch(mainSource, /busyStatuses\.has\(/, 'the inline busy-status set is gone from the apply gate');
  const cliSource = readFileSync(join(repoRoot, 'scripts', 'rollback-orbit.mjs'), 'utf8');
  assert.match(cliSource, /evaluateQueueIdle/);
  assert.equal(UPDATE_BUSY_STATUSES.includes('running'), true);
  assert.equal(UPDATE_BUSY_STATUSES.includes('queued'), true);
  assert.equal(isBusyQueueStatus(' RUNNING '), true);
  assert.equal(isBusyQueueStatus('completed'), false);
  assert.equal(evaluateQueueIdle(null).idle, false, 'an unreadable queue is never idle');
});

test('#7582 the script, npm entry, packaged shortcut and Start-menu shortcut all exist', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.rollback, 'node scripts/rollback-orbit.mjs');
  const extra = pkg.build.extraResources.map((entry) => entry.from);
  assert.equal(extra.includes('scripts/rollback-orbit.cmd'), true, 'the packaged shortcut is copied into resources/');
  const nsis = readFileSync(join(repoRoot, 'scripts', 'nsis-after-install.nsh'), 'utf8');
  assert.match(nsis, /CreateShortcut "\$SMPROGRAMS\\Roll Back Orbit\.lnk"/);
  assert.match(nsis, /Delete "\$SMPROGRAMS\\Roll Back Orbit\.lnk"/);
  const cmd = readFileSync(join(repoRoot, 'scripts', 'rollback-orbit.cmd'), 'utf8');
  assert.match(cmd, /rollback-orbit\.mjs/);
  assert.match(cmd, /ELECTRON_RUN_AS_NODE=1/, 'the packaged path runs the asar entry through Orbit`s own runtime');
  const cli = readFileSync(join(repoRoot, 'scripts', 'rollback-orbit.mjs'), 'utf8');
  assert.match(cli, /--updated', '\/S'\]/, 'Windows installs exactly the way electron-updater does: --updated /S');
});

test('#7582 the Updates panel offers rollback, names both versions, and shows the skip record', () => {
  // Static review of the changed UI (this project skips live browser
  // verification): the panel copy, the confirmation, and the bridge calls.
  const settings = readFileSync(join(repoRoot, 'src', 'modules', 'settings.js'), 'utf8');
  assert.match(settings, /Roll back to \$\{targetVersion\}/);
  assert.match(settings, /Roll back from \$\{currentVersion\} to \$\{targetVersion\}\?/, 'the confirmation names BOTH versions');
  assert.match(settings, /Also restore data from before the update/);
  assert.match(settings, /Your current data is kept\. Nothing is deleted\./, 'keeping data is the default copy');
  assert.match(settings, /Skipping \$\{_updatesVersionLabel\(skip\.version\)\}/);
  assert.match(settings, /Stop skipping/);
  assert.match(settings, /Last rollback/);
  assert.match(settings, /window\.orbit\.updates\.rollback\(\{ restoreData:/);
  assert.match(settings, /updates\?\.stopSkipping\?\.\(\)/);
  assert.match(settings, /window\.orbit\.updates\.getRollbackState/);
  assert.match(settings, /updatesRefreshRollbackState\(\)/);
  // The skip banner has to be reachable from the live status too.
  assert.match(settings, /if \(s\.state === 'skipped'\) return `Skipping/);
  const preload = readFileSync(join(repoRoot, 'electron', 'preload.cjs'), 'utf8');
  assert.match(preload, /getRollbackState: \(\) => ipcRenderer\.invoke\('updates:getRollbackState'\)/);
  assert.match(preload, /stopSkipping: \(\) => ipcRenderer\.invoke\('updates:stopSkipping'\)/);
  assert.match(preload, /restoreData: options\?\.restoreData === true/, 'the data restore is coerced, not passed through');
});
