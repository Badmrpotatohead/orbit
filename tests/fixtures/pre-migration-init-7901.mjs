import { createOrbitDataSnapshot, listOrbitDataSnapshots } from '../../src/orbit-data-snapshot.js';
import { getDatabase } from '../../src/db-driver.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configPath, queueDb } from '../../src/paths.js';
import { reconcileArtifactStagingOnStartup } from '../../src/modules/artifact-staging.js';

const scenario = process.argv[2] || 'normal';
const queue = await import('../../src/queue.js');
const originalConfig = readFileSync(configPath, 'utf8');
const events = [];
let recoveryPromise = null;
const options = {
  afterPhase: (phase) => {
    events.push(phase);
    if (scenario === `fail-phase:${phase}`) throw new Error(`injected ${phase}`);
  },
  pruneSnapshots: async () => { events.push('retention'); },
  recoverArtifacts: async () => { events.push('artifact-recovery'); },
};

if (scenario === 'backup-failure') {
  options.createSnapshot = (settings) => createOrbitDataSnapshot({ ...settings,
    openDatabase: () => ({ backup: async () => { throw new Error('injected backup failure'); }, close() {} }),
  });
} else if (scenario === 'verify-failure') {
  options.verifySnapshot = async () => false;
} else if (scenario === 'config-copy-failure') {
  options.createSnapshot = (settings) => createOrbitDataSnapshot({ ...settings,
    copyFile: async () => { throw new Error('injected config copy failure'); },
  });
} else if (scenario === 'manifest-failure') {
  options.createSnapshot = (settings) => createOrbitDataSnapshot({ ...settings,
    publishManifest: async () => { throw new Error('injected manifest failure'); },
  });
} else if (scenario === 'config-ledger-failure') {
  options.migrateLegacyConfig = () => { throw new Error('injected config write failure'); };
} else if (scenario === 'retention-error') {
  options.pruneSnapshots = async () => { events.push('retention-error'); throw new Error('injected retention error'); };
} else if (scenario === 'self-build-after-swap') {
  options.selfBuildFailureAt = 'after_swap';
} else if (scenario === 'artifact-real') {
  options.recoverArtifacts = ({ db, log }) => {
    events.push('artifact-recovery');
    recoveryPromise = reconcileArtifactStagingOnStartup({ db, log,
      releaseBuildsRoot: join(process.env.ORBIT_CONFIG_DIR, 'release-builds-test') });
    return recoveryPromise;
  };
}

let sharedPromise = null;
let unavailableWhilePending = null;
let sourceUnchangedWhilePending = null;
let result = 'resolved';
let error = null;
try {
  if (scenario === 'delayed-verification') {
    let release;
    let entered;
    const verificationEntered = new Promise((resolve) => { entered = resolve; });
    options.verifySnapshot = () => new Promise((resolve) => { release = resolve; entered(); });
    const pending = queue.initQueue(options);
    try { queue.getDb(); unavailableWhilePending = false; } catch { unavailableWhilePending = true; }
    await verificationEntered;
    release(true);
    await pending;
  } else if (scenario === 'concurrent') {
    let release;
    let copies = 0;
    options.createSnapshot = (settings) => new Promise((resolve, reject) => {
      copies += 1;
      release = () => createOrbitDataSnapshot(settings).then(resolve, reject);
    });
    const first = queue.initQueue(options);
    const second = queue.initQueue();
    sharedPromise = first === second && copies === 1;
    try { queue.getDb(); unavailableWhilePending = false; } catch { unavailableWhilePending = true; }
    const source = getDatabase(queueDb, { readonly: true, fileMustExist: true });
    try { sourceUnchangedWhilePending = source.prepare("SELECT value FROM sentinel WHERE value = 'wal-only'").get()?.value === 'wal-only'; }
    finally { source.close(); }
    release();
    await Promise.all([first, second]);
  } else {
    await queue.initQueue(options);
  }
} catch (failure) {
  result = 'rejected';
  error = failure?.message || String(failure);
}

let dbAvailable = true;
try { queue.getDb(); } catch { dbAvailable = false; }
const configUnchangedAfterFailure = result === 'rejected' ? readFileSync(configPath, 'utf8') === originalConfig : null;
const snapshotsAfterFailure = listOrbitDataSnapshots(null, process.env.ORBIT_CONFIG_DIR)
  .filter((snapshot) => snapshot.kind === 'pre-migration')
  .map((snapshot) => ({ complete: snapshot.complete, migration: snapshot.manifest?.migration || null }));
let retry = null;
if (result === 'rejected' && scenario !== 'normal') {
  try { await queue.initQueue(); retry = 'resolved'; }
  catch (failure) { retry = failure?.message || String(failure); }
}
if (recoveryPromise) await recoveryPromise;
if (dbAvailable) queue.getDb().close();
const snapshots = listOrbitDataSnapshots(null, process.env.ORBIT_CONFIG_DIR)
  .filter((snapshot) => snapshot.kind === 'pre-migration')
  .map((snapshot) => ({ directory: snapshot.directory, complete: snapshot.complete,
    migration: snapshot.manifest?.migration || null }));
console.log(JSON.stringify({ result, error, dbAvailable, retry, events, snapshots,
  snapshotsAfterFailure, configUnchangedAfterFailure,
  sharedPromise, unavailableWhilePending, sourceUnchangedWhilePending }));
