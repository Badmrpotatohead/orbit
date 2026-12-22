#!/usr/bin/env node
// ============================================================================
// #7582 — roll back Orbit to the previous published release, with no renderer.
// ----------------------------------------------------------------------------
// This is the CLI half of the one-click rollback, for when the dashboard will
// not open. It performs the SAME steps the Updates panel performs, through the
// same module (src/rollback.js), so there is one implementation of "which
// release, which asset, is the hash right, what is skipped, what the receipt
// says" and only the hosts differ:
//
//   1. resolve the target release  — published, non-draft, non-prerelease,
//                                    strictly older than the running version
//   2. download the installer for this platform and verify its sha512 against
//      that release's own latest.yml / latest-mac.yml — before anything runs
//   3. snapshot ~/.orbit (SQLite backup API, verified, newest three kept)
//   4. record the rolled-back-from version as skipped, then write the receipt
//   5. install it the way an update installs (Windows: `--updated /S`)
//
// Usage:
//   npm run rollback -- --dry-run
//   npm run rollback -- --yes
//   npm run rollback -- --yes --restore-data
//   node scripts/rollback-orbit.mjs --help
// ============================================================================

import { spawn } from '../src/managed-child-process.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

import { installedAppAsarCandidates, readPackagedAppVersion } from '../src/asar-package-version.js';
import { mutateConfig } from '../src/config.js';
import {
  appendRollbackHistory,
  buildSkipRecord,
  defaultFetchReleases,
  runRollback,
  selectRollbackRelease,
  writeSkipRecordToConfig,
} from '../src/rollback.js';
import {
  createOrbitDataSnapshot,
  findSnapshotForVersion,
  pruneOrbitDataSnapshots,
} from '../src/orbit-data-snapshot.js';
import { writePendingRestoreRequest } from '../src/rollback-restore.js';
import { installVerifiedLinuxRollback } from '../src/rollback-linux.js';
import { evaluateQueueIdle } from '../src/update-queue-gate.js';
import { resolveOrbitPort } from '../src/orbit-port.js';
import { lockSecretPath, orbitDir as defaultOrbitDirPath, configPath } from '../src/paths.js';

const HELP = `Orbit rollback (#7582)

  npm run rollback -- [options]

Rolls Orbit back to the newest PUBLISHED release older than the running version.
The installer's sha512 is verified against that release's latest.yml /
latest-mac.yml before anything runs, Orbit's data is snapshotted first, and the
version you rolled back from is recorded as skipped.

Options:
  --dry-run                 Print what would be downloaded, verified, snapshotted
                            and restored. Downloads nothing, writes nothing.
  --yes                     Skip the interactive confirmation.
  --to <version>            Roll back to one specific published release.
  --restore-data            Also restore the data from before the update. Only
                            available when a snapshot for the running version
                            exists; the current data is snapshotted first.
  --from-version <version>  Override the detected running version.
  --install-dir <path>      Directory the app is installed in (defaults to the
                            standard per-user location).
  --force-queue-busy        Not supported: refuses to bypass the queue gate.
  --help                    This text.
`;

function parseArgs(argv) {
  const options = {
    dryRun: false, yes: false, restoreData: false,
    to: null, fromVersion: null, installDir: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--restore-data') options.restoreData = true;
    else if (arg === '--to') options.to = next();
    else if (arg === '--from-version') options.fromVersion = next();
    else if (arg === '--install-dir') options.installDir = next();
    else if (arg === '--force-queue-busy') throw new Error('--force-queue-busy is not supported. A rollback never runs while prompts are executing.');
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

/**
 * Which version is installed? Prefer the installed app.asar, because a source
 * checkout is not the running build. Every source is named in the output so the
 * operator can see what was used.
 */
export function resolveRunningVersion({ override = null, installDir = null, env = process.env, log = console.log } = {}) {
  if (override) return { version: String(override).trim(), source: '--from-version' };
  for (const candidate of installedAppAsarCandidates({ env, installDir })) {
    if (!existsSync(candidate)) continue;
    try {
      const version = readPackagedAppVersion(candidate);
      log(`[rollback] running version ${version} (installed build: ${candidate})`);
      return { version, source: candidate };
    } catch (error) {
      log(`[rollback] could not read ${candidate}: ${error?.message || error}`);
    }
  }
  // A source launch (`npm start`) reports the checkout version.
  const repoPackage = resolve(fileURLToPath(new URL('../package.json', import.meta.url)));
  try {
    const version = String(JSON.parse(readFileSync(repoPackage, 'utf8')).version || '').trim();
    if (version) {
      log(`[rollback] running version ${version} (source checkout: ${repoPackage}) — pass --from-version if the installed build differs`);
      return { version, source: repoPackage };
    }
  } catch { /* fall through */ }
  return { version: '', source: null };
}

async function readLockSecret() {
  try {
    const value = readFileSync(lockSecretPath, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

/**
 * The CLI's queue gate. The panel path asks the running server; this asks the
 * same endpoints and treats an unreachable server as idle (a stopped Orbit
 * cannot be executing a prompt) and an unreadable-but-reachable one as BUSY.
 */
async function cliQueueGate({ log = console.log } = {}) {
  const port = resolveOrbitPort();
  const base = `http://127.0.0.1:${port}`;
  const token = await readLockSecret();
  const headers = token ? { 'x-orbit-token': token, Accept: 'application/json' } : { Accept: 'application/json' };
  try {
    const response = await fetch(`${base}/queue/all?activeOnly=true&limit=500`, { headers, signal: AbortSignal.timeout(4000) });
    if (response.ok) {
      const data = await response.json().catch(() => null);
      const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : null);
      return evaluateQueueIdle(items);
    }
    log(`[rollback] /queue/all returned HTTP ${response.status}; falling back to /api/health`);
  } catch (error) {
    // Orbit is not running: nothing can be executing.
    log(`[rollback] Orbit's server is not reachable on ${base} (${error?.code || error?.name || 'error'}); treating the queue as idle`);
    return { idle: true, reason: 'server-not-running' };
  }
  try {
    const health = await fetch(`${base}/api/health`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!health.ok) return { idle: false, reason: 'queue-state-unavailable' };
    const payload = await health.json().catch(() => null);
    const running = Number(payload?.queue_runner?.runningSessions);
    if (!Number.isFinite(running)) return { idle: false, reason: 'queue-state-unavailable' };
    return running > 0 ? { idle: false, reason: 'queue-busy', count: running } : { idle: true, reason: 'health-running-sessions' };
  } catch {
    return { idle: false, reason: 'queue-state-unavailable' };
  }
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolveAnswer) => readline.question(`${question} `, resolveAnswer));
    return /^(y|yes)$/i.test(String(answer).trim());
  } finally {
    readline.close();
  }
}

function installVerified({ installerPath, platform = process.platform, log = console.log } = {}) {
  if (platform === 'win32') {
    // Exactly electron-updater's NSIS shape: `--updated /S`. Silent, so the
    // installer's own IfSilent-guarded clean-install prompt cannot fire, and the
    // wipe-on-next-update sentinel is a different file this path never writes.
    const child = spawn(installerPath, ['--updated', '/S'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log(`[rollback] installer started (pid=${child.pid || 'unknown'}): "${installerPath}" --updated /S`);
    log('[rollback] Orbit will be closed and replaced. This window only launches it.');
    return Promise.resolve({ ok: true, started: true });
  }
  if (platform === 'linux') {
    const result = installVerifiedLinuxRollback({ installerPath, spawnImpl: spawn, log });
    if (result.ok && result.relaunch) {
      log('[rollback] Close Orbit, then start it again to run the restored version.');
    }
    return Promise.resolve(result);
  }
  const child = spawn('open', [installerPath], { detached: true, stdio: 'ignore' });
  child.unref();
  log(`[rollback] opened the verified installer for a manual install: ${installerPath}`);
  return Promise.resolve({ ok: true, started: true, manual: true });
}

async function listRollbackTargets({ runningVersion, log = console.log } = {}) {
  const releases = await defaultFetchReleases({});
  const target = selectRollbackRelease(releases, { runningVersion });
  return { releases, target };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(HELP); return 0; }

  const log = (message) => console.log(message);
  const orbitDir = defaultOrbitDirPath;
  const resolved = resolveRunningVersion({ override: options.fromVersion, installDir: options.installDir, log });
  if (!resolved.version) {
    console.error('[rollback] Could not determine the running version. Pass --from-version <x.y.z>.');
    return 2;
  }

  let releases = null;
  let target = null;
  try {
    ({ releases, target } = await listRollbackTargets({ runningVersion: resolved.version, log }));
  } catch (error) {
    console.error(`[rollback] Could not read the releases feed: ${error?.message || error}`);
    return 2;
  }
  if (!target) {
    console.error(`[rollback] No published (non-draft, non-prerelease) release older than ${resolved.version} exists.`);
    return 2;
  }
  const targetVersion = String(target.tag_name || '').replace(/^v/i, '');

  console.log(`[rollback] config: ${configPath}`);
  console.log(`[rollback] target release: ${targetVersion}${target.published_at ? ` (published ${target.published_at})` : ''}`);
  console.log(`[rollback] platform: ${process.platform}; data: ${options.restoreData ? 'restore from before the update' : 'keep current data'}`);
  if (options.dryRun) console.log('[rollback] DRY RUN — nothing will be downloaded, written, installed, or restored.');

  if (!options.dryRun && !options.yes) {
    const queue = await cliQueueGate({ log });
    if (!queue.idle) {
      console.error(`[rollback] Refused: ${queue.reason === 'queue-busy' ? `${queue.count || 'some'} session(s) are executing` : 'the queue state could not be verified'}.`);
      return 3;
    }
    const confirmed = await confirm(`Roll back from ${resolved.version} to ${targetVersion} and restart Orbit? [y/N]`);
    if (!confirmed) { console.log('[rollback] Cancelled — nothing was changed.'); return 1; }
  }

  const result = await runRollback({
    orbitDir,
    runningVersion: resolved.version,
    targetVersion: options.to || null,
    platform: process.platform,
    dryRun: options.dryRun,
    restoreData: options.restoreData,
    mode: 'cli',
    log,
    queueGate: { check: () => cliQueueGate({ log }) },
    fetchReleases: async () => releases,
    createSnapshot: (snapshotOptions) => createOrbitDataSnapshot({ ...snapshotOptions, orbitDir, log }),
    pruneSnapshots: () => pruneOrbitDataSnapshots({ orbitDir, log }),
    findSnapshotForVersion: (findOptions) => findSnapshotForVersion({ ...findOptions, orbitDir }),
    writeRestoreRequest: (requestOptions) => writePendingRestoreRequest({ ...requestOptions, orbitDir }),
    recordSkip: (record) => { mutateConfig((config) => writeSkipRecordToConfig(config, record)); return record; },
    writeReceipt: async (entry) => {
      const recorded = await appendRollbackHistory({ orbitDir, entry });
      mutateConfig((config) => {
        const updates = config.updates && typeof config.updates === 'object' && !Array.isArray(config.updates)
          ? config.updates
          : (config.updates = {});
        updates.lastRollback = entry;
        return config;
      });
      return recorded;
    },
    install: installVerified,
  });

  if (result.dryRun) {
    const plan = result.plan;
    console.log('[rollback] would install:');
    console.log(`  release      : ${plan.toVersion} (${plan.releaseUrl || 'no release url'})`);
    console.log(`  channel file : ${plan.channelUrl}`);
    console.log(`  installer    : ${plan.asset.name} <- ${plan.asset.url}`);
    console.log(`  verify sha512: ${plan.expectedSha512}`);
    console.log(`  snapshot     : ${join(orbitDir, 'backups', `pre-update-${plan.fromVersion}-<timestamp>`)} (newest ${3} kept)`);
    console.log(`  skip record  : ${plan.fromVersion} recorded as skipped`);
    console.log(`  restore data : ${plan.restoreData ? `yes — from ${plan.restoreSource} (current data snapshotted first)` : 'no — current data kept'}`);
    console.log(`  queue state  : ${plan.queueIdle ? 'idle' : `busy/unknown (${plan.queueReason || 'unknown'})`}`);
    console.log('[rollback] dry run complete — nothing was changed.');
    return 0;
  }

  if (!result.ok) {
    console.error(`[rollback] FAILED (${result.reason}): ${result.message || ''}`);
    return 4;
  }
  console.log(`[rollback] ${result.plan.toVersion} verified (sha512 ${result.receipt.verifiedSha512}) and handed to the installer.`);
  console.log(`[rollback] snapshot: ${result.receipt.snapshotPath}`);
  console.log(`[rollback] ${result.plan.fromVersion} is now skipped; a strictly newer release clears it, or "Stop skipping" in Settings > Updates.`);
  if (result.plan.restorePending) {
    console.log(`[rollback] your current data will be snapshotted and then replaced from ${result.plan.restoreSource} on the next launch, before the queue opens.`);
  }
  return 0;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`[rollback] ${error?.message || error}`);
      process.exitCode = 4;
    });
}

export { cliQueueGate, installVerified, parseArgs };
