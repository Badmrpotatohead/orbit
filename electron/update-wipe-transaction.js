import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { dirname } from 'node:path';

export const UPDATE_WIPE_SCHEMA_VERSION = 1;

export const UPDATE_WIPE_STATES = Object.freeze({
  REQUESTED: 'requested',
  CLAIMED: 'claimed-for-install',
  VERSION_CONFIRMED: 'update-version-confirmed',
  WIPE_RUNNING: 'wipe-running',
  WIPE_VERIFIED: 'wipe-verified',
  CONSUMED_PERSISTED: 'consumed-record-persisted',
  JOURNAL_REMOVED: 'transaction-journal-removed',
});

export const UPDATE_QUIT_STATES = Object.freeze({
  NORMAL: 'normal',
  CHECKING_AUTO_QUIT: 'checking-auto-quit',
  CLEANUP_FOR_INSTALL: 'cleanup-for-install',
  INSTALLER_OWNED_QUIT: 'installer-owned-quit',
  NORMAL_QUIT: 'normal-quit',
});

const INSTALL_LOCK_VALUE = 'install';

function asErrorMessage(error) {
  return error?.message || String(error || 'Unknown update wipe failure');
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function assertVersion(value, label) {
  const version = typeof value === 'string' ? value.trim() : '';
  if (!version) throw new TypeError(`${label} must be a non-empty version string`);
  return version;
}

function validateTransaction(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('Update wipe transaction is not an object.');
  }
  if (record.schemaVersion !== UPDATE_WIPE_SCHEMA_VERSION) {
    throw new Error(`Unsupported update wipe schema version: ${record.schemaVersion}`);
  }
  if (typeof record.transactionId !== 'string' || !record.transactionId) {
    throw new Error('Update wipe transaction has no transaction ID.');
  }
  if (!Object.values(UPDATE_WIPE_STATES).includes(record.state)) {
    throw new Error(`Invalid update wipe transaction state: ${record.state}`);
  }
  if (typeof record.requestedAt !== 'string' || !record.requestedAt) {
    throw new Error('Update wipe transaction has no request timestamp.');
  }
  assertVersion(record.fromVersion, 'update wipe source version');
  if (record.state !== UPDATE_WIPE_STATES.REQUESTED) {
    assertVersion(record.targetVersion, 'update wipe target version');
    if (record.targetVersion === record.fromVersion) {
      throw new Error('Update wipe transaction source and target versions must differ.');
    }
    if (typeof record.installSource !== 'string' || !record.installSource) {
      throw new Error('Claimed update wipe transaction has no install source.');
    }
  }
  return record;
}

function failureFromTeardown(result) {
  if (!result || typeof result !== 'object') return 'Reset teardown returned no structured result.';
  const phase = result.failedPhase || result.phase || result.phaseReason || result.reason;
  const detail = result.failures?.find((failure) => failure?.message)?.message || result.error;
  return [phase, detail].filter(Boolean).join(': ') || 'Reset teardown was not fully verified.';
}

export function isVerifiedResetResult(result) {
  const phases = result?.phases;
  return result?.ok === true
    && result?.status === 'reset-complete'
    && phases?.serverStop?.ok === true
    && phases?.targetPlan?.ok === true
    && phases?.filesystemDelete?.ok === true
    && phases?.filesystemVerify?.ok === true
    && phases?.keychainDelete?.ok === true
    && phases?.vaultStateClear?.ok === true;
}

/**
 * Real durable filesystem adapter. Tests inject an in-memory implementation so
 * they never touch Orbit data, updater state, or the OS keychain.
 */
export function createNodeUpdateWipeFilesystem({ fs, isProcessAlive = () => false }) {
  if (!fs) throw new TypeError('createNodeUpdateWipeFilesystem requires fs');

  async function syncDirectoryBestEffort(path) {
    let handle;
    try {
      handle = await fs.open(path, 'r');
      await handle.sync();
    } catch {
      // Windows commonly rejects directory fsync. The file fsync + atomic
      // rename remains the strongest operation available there.
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function atomicWriteJson(path, value) {
    await fs.mkdir(dirname(path), { recursive: true });
    const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
    let handle;
    try {
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temporaryPath, path);
      await syncDirectoryBestEffort(dirname(path));
    } catch (error) {
      await handle?.close().catch(() => {});
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function readJson(path) {
    async function assertPrivateRegularFile() {
      const info = await fs.lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error('Update wipe durable state must be an ordinary file.');
      }
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
        throw new Error('Update wipe durable state is not owned by the current user.');
      }
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        throw new Error('Update wipe durable state must not be accessible by group or other users.');
      }
      return info;
    }

    try {
      const before = await assertPrivateRegularFile();
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const handle = await fs.open(path, fsConstants.O_RDONLY | noFollow);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
          throw new Error('Update wipe durable state changed while it was being opened.');
        }
        const contents = await handle.readFile('utf8');
        const after = await handle.stat();
        if (after.dev !== before.dev || after.ino !== before.ino || after.size !== opened.size) {
          throw new Error('Update wipe durable state changed while it was being read.');
        }
        return JSON.parse(contents);
      } finally {
        await handle.close().catch(() => {});
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function exists(path) {
    try {
      await fs.access(path);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  async function remove(path) {
    await fs.rm(path, { force: true });
    await syncDirectoryBestEffort(dirname(path));
  }

  async function rename(source, target) {
    await fs.rename(source, target);
    await syncDirectoryBestEffort(dirname(target));
  }

  async function tryAcquireLock(path, owner) {
    const attempt = async () => {
      let handle;
      try {
        handle = await fs.open(path, 'wx');
        await handle.writeFile(`${JSON.stringify(owner)}\n`, 'utf8');
        await handle.sync();
        return {
          acquired: true,
          release: async () => {
            await handle.close().catch(() => {});
            await remove(path).catch(() => {});
          },
        };
      } catch (error) {
        await handle?.close().catch(() => {});
        if (error?.code !== 'EEXIST') throw error;
        return { acquired: false };
      }
    };

    let result = await attempt();
    if (result.acquired) return result;
    const existing = await readJson(path).catch(() => null);
    // An unreadable/incomplete lock may be an active owner between exclusive
    // create and durable write. Fail closed instead of unlinking it on Unix.
    if (!Number.isInteger(existing?.pid) || isProcessAlive(existing.pid)) return result;
    await remove(path).catch(() => {});
    result = await attempt();
    return result;
  }

  return Object.freeze({ atomicWriteJson, exists, readJson, remove, rename, tryAcquireLock });
}

export function createUpdateWipeTransaction({
  paths,
  journalFs,
  versions,
  now = () => new Date().toISOString(),
  uuid = randomUUID,
  processIdentity = () => ({ pid: process.pid, id: randomUUID() }),
  queueGate,
  actionLock,
  cleanup,
  teardown,
  updater,
  // #7582 — pre-update data snapshot. Optional so pre-#7582 callers still
  // construct a transaction, but the production wiring always supplies it and
  // a failing snapshot then BLOCKS the install: an update is never applied
  // without a restore point.
  snapshot = null,
  appLifecycle,
  cleanConfig,
  log = () => {},
  reportFailure = () => {},
}) {
  for (const name of ['request', 'journal', 'ownerLock', 'cleanConfig']) {
    if (typeof paths?.[name] !== 'string' || !paths[name]) throw new TypeError(`paths.${name} is required`);
  }
  for (const [name, value] of Object.entries({ journalFs, versions, queueGate, actionLock, cleanup, teardown, updater, appLifecycle, cleanConfig })) {
    if (!value) throw new TypeError(`${name} dependency is required`);
  }

  let quitState = UPDATE_QUIT_STATES.NORMAL;
  let downloadedVersion = null;
  let installCallMade = false;
  let installLockLatched = false;
  let startupOwnership = null;
  let startupWipeAttempted = false;

  async function readRecord(path) {
    const value = await journalFs.readJson(path);
    return value ? validateTransaction(value) : null;
  }

  async function writeRecord(path, record) {
    validateTransaction(record);
    await journalFs.atomicWriteJson(path, record);
    return record;
  }

  async function transition(record, state, patch = {}) {
    const next = { ...record, ...patch, state };
    await writeRecord(paths.journal, next);
    log(`[updates] wipe transaction ${record.transactionId}: ${record.state} -> ${state}`);
    return next;
  }

  async function getRequestRecord() {
    return readRecord(paths.request);
  }

  async function getJournalRecord() {
    return readRecord(paths.journal);
  }

  async function migrateLegacyRequest() {
    if (!paths.legacyRequest || !await journalFs.exists(paths.legacyRequest)) return;
    const existing = await getRequestRecord() || await getJournalRecord();
    if (!existing) {
      await writeRecord(paths.request, {
        schemaVersion: UPDATE_WIPE_SCHEMA_VERSION,
        transactionId: uuid(),
        state: UPDATE_WIPE_STATES.REQUESTED,
        requestedAt: now(),
        fromVersion: assertVersion(versions.current(), 'current version'),
        targetVersion: null,
        installSource: null,
        attempts: 0,
        migratedFromLegacyMarker: true,
      });
    }
    await journalFs.remove(paths.legacyRequest);
    log('[updates] migrated legacy wipe-on-update marker to the external request record');
  }

  async function isWipeRequested() {
    await migrateLegacyRequest();
    const [request, journal] = await Promise.all([getRequestRecord(), getJournalRecord()]);
    return Boolean(request || (journal && journal.state !== UPDATE_WIPE_STATES.CONSUMED_PERSISTED));
  }

  async function setWipeRequested(enabled) {
    await migrateLegacyRequest();
    if (enabled !== true) {
      const journal = await getJournalRecord();
      if (!journal || journal.state === UPDATE_WIPE_STATES.REQUESTED) {
        await journalFs.remove(paths.request);
        if (journal?.state === UPDATE_WIPE_STATES.REQUESTED) await journalFs.remove(paths.journal);
        return { enabled: false };
      }
      return { enabled: true, reason: 'install-already-claimed' };
    }

    const existing = await getRequestRecord() || await getJournalRecord();
    if (existing) return { enabled: true, transactionId: existing.transactionId };
    const record = {
      schemaVersion: UPDATE_WIPE_SCHEMA_VERSION,
      transactionId: uuid(),
      state: UPDATE_WIPE_STATES.REQUESTED,
      requestedAt: now(),
      fromVersion: assertVersion(versions.current(), 'current version'),
      targetVersion: null,
      installSource: null,
      attempts: 0,
    };
    await writeRecord(paths.request, record);
    return { enabled: true, transactionId: record.transactionId };
  }

  async function claimRequestForInstall(targetVersion, installSource) {
    await migrateLegacyRequest();
    const target = assertVersion(targetVersion, 'downloaded target version');
    const fromVersion = assertVersion(versions.current(), 'current version');
    if (target === fromVersion) throw new Error(`Downloaded update target ${target} matches the current Orbit version.`);
    let journal = await getJournalRecord();
    if (!journal) {
      const request = await getRequestRecord();
      if (!request) return null;
      try {
        await journalFs.rename(paths.request, paths.journal);
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        await writeRecord(paths.journal, request);
        await journalFs.remove(paths.request);
      }
      journal = await getJournalRecord();
    }
    if (journal.state !== UPDATE_WIPE_STATES.REQUESTED) {
      if (journal.targetVersion && journal.targetVersion !== target) {
        throw new Error(`Existing wipe transaction targets ${journal.targetVersion}, not downloaded version ${target}.`);
      }
      return journal;
    }
    return transition(journal, UPDATE_WIPE_STATES.CLAIMED, {
      requestedFromVersion: journal.fromVersion,
      fromVersion,
      targetVersion: target,
      installSource: String(installSource || 'unknown'),
      claimedAt: now(),
    });
  }

  async function restoreRequestAfterIncompleteInstall(record, currentVersion) {
    const restored = await transition(record, UPDATE_WIPE_STATES.REQUESTED, {
      targetVersion: null,
      installSource: null,
      restoredAt: now(),
      lastFailure: `Install did not complete; Orbit is still ${currentVersion}.`,
    });
    await journalFs.rename(paths.journal, paths.request);
    log(`[updates] wipe transaction ${record.transactionId}: install incomplete; request restored`);
    return { ok: true, action: 'request-restored', transaction: restored };
  }

  async function acquireStartupOwnership(mode) {
    if (startupOwnership) return true;
    const owner = { ...processIdentity(), mode, acquiredAt: now() };
    const claim = await journalFs.tryAcquireLock(paths.ownerLock, owner);
    if (!claim?.acquired) return false;
    startupOwnership = claim;
    return true;
  }

  async function releaseStartupOwnership() {
    if (!startupOwnership) return;
    await startupOwnership.release();
    startupOwnership = null;
  }

  async function persistConsumed(record, currentVersion) {
    const consumedRecord = {
      schemaVersion: UPDATE_WIPE_SCHEMA_VERSION,
      transactionId: record.transactionId,
      fromVersion: record.fromVersion,
      targetVersion: record.targetVersion,
      installSource: record.installSource,
      requestedAt: record.requestedAt,
      consumedAt: now(),
      attempts: record.attempts,
      state: UPDATE_WIPE_STATES.CONSUMED_PERSISTED,
    };
    const config = cleanConfig.build({ currentVersion, consumedRecord: clone(consumedRecord) });
    await journalFs.atomicWriteJson(paths.cleanConfig, config);
    return consumedRecord;
  }

  async function removeConsumedJournal(record) {
    await journalFs.remove(paths.journal);
    log(`[updates] wipe transaction ${record.transactionId}: ${UPDATE_WIPE_STATES.CONSUMED_PERSISTED} -> ${UPDATE_WIPE_STATES.JOURNAL_REMOVED}`);
    return { ...record, state: UPDATE_WIPE_STATES.JOURNAL_REMOVED };
  }

  async function consumeAtStartup({ mode }) {
    if (mode === 'server-sidecar') return { ok: true, action: 'sidecar-not-owner' };
    if (!['desktop-parent', 'standalone-server'].includes(mode)) {
      throw new TypeError(`Unknown update wipe startup mode: ${mode}`);
    }
    const hasClaimedJournal = await journalFs.exists(paths.journal);
    const hasLegacyRequest = paths.legacyRequest ? await journalFs.exists(paths.legacyRequest) : false;
    if (!hasClaimedJournal && !hasLegacyRequest) return { ok: true, action: 'no-claimed-transaction' };
    if (!await acquireStartupOwnership(mode)) return { ok: true, action: 'owned-by-another-process' };

    await migrateLegacyRequest();

    let record = await getJournalRecord();
    if (!record) {
      await releaseStartupOwnership();
      return { ok: true, action: 'no-claimed-transaction' };
    }
    const currentVersion = assertVersion(versions.current(), 'current version');
    const existingConfig = await cleanConfig.read().catch(() => null);
    const consumed = cleanConfig.getConsumedRecord(existingConfig);
    if (consumed?.transactionId === record.transactionId) {
      const removed = await removeConsumedJournal(record);
      return { ok: true, action: 'stale-consumed-journal-removed', transaction: removed };
    }

    if (record.state === UPDATE_WIPE_STATES.REQUESTED) {
      await journalFs.rename(paths.journal, paths.request);
      return { ok: true, action: 'request-restored', transaction: record };
    }
    if (record.state === UPDATE_WIPE_STATES.CLAIMED) {
      if (currentVersion === record.fromVersion) {
        return restoreRequestAfterIncompleteInstall(record, currentVersion);
      }
      if (currentVersion !== record.targetVersion) {
        const message = `Expected installed version ${record.targetVersion}, but found ${currentVersion}; wipe retained for recovery.`;
        log(`[updates] ${message}`);
        reportFailure(message, { transaction: clone(record) });
        return { ok: false, action: 'unexpected-version', error: message, transaction: record };
      }
      record = await transition(record, UPDATE_WIPE_STATES.VERSION_CONFIRMED, { versionConfirmedAt: now() });
    }

    if (record.state === UPDATE_WIPE_STATES.CONSUMED_PERSISTED) {
      const message = 'Consumed update wipe journal has no matching durable config record; journal retained.';
      reportFailure(message, { transaction: clone(record) });
      return { ok: false, action: 'consumed-record-missing', error: message, transaction: record };
    }
    if (![UPDATE_WIPE_STATES.VERSION_CONFIRMED, UPDATE_WIPE_STATES.WIPE_RUNNING, UPDATE_WIPE_STATES.WIPE_VERIFIED].includes(record.state)) {
      return { ok: false, action: 'unsupported-state', transaction: record };
    }
    if (currentVersion !== record.targetVersion) {
      const message = `Wipe transaction target ${record.targetVersion} does not match current version ${currentVersion}; journal retained.`;
      reportFailure(message, { transaction: clone(record) });
      return { ok: false, action: 'unexpected-version', error: message, transaction: record };
    }
    if (startupWipeAttempted) return { ok: false, action: 'attempt-already-made', transaction: record };
    startupWipeAttempted = true;

    record = await transition(record, UPDATE_WIPE_STATES.WIPE_RUNNING, {
      attempts: Number(record.attempts || 0) + 1,
      lastAttemptAt: now(),
      lastFailure: null,
    });
    let result;
    try {
      result = await teardown.run();
    } catch (error) {
      result = { ok: false, reason: 'teardown-threw', error: asErrorMessage(error) };
    }
    if (!isVerifiedResetResult(result)) {
      const failure = failureFromTeardown(result);
      record = await transition(record, UPDATE_WIPE_STATES.WIPE_RUNNING, { lastFailure: failure });
      reportFailure(failure, result);
      return { ok: false, action: 'wipe-failed', error: failure, teardown: result, transaction: record };
    }

    record = await transition(record, UPDATE_WIPE_STATES.WIPE_VERIFIED, { wipeVerifiedAt: now() });
    const consumedRecord = await persistConsumed(record, currentVersion);
    record = await transition(record, UPDATE_WIPE_STATES.CONSUMED_PERSISTED, { consumedAt: consumedRecord.consumedAt });
    const removed = await removeConsumedJournal(record);
    return { ok: true, action: 'wipe-committed', teardown: result, transaction: removed };
  }

  function setDownloadedUpdate(info) {
    const version = typeof info?.version === 'string' ? info.version.trim() : '';
    downloadedVersion = version || null;
    return downloadedVersion;
  }

  function hasDownloadedUpdate() {
    return updater.isDownloaded() === true && Boolean(downloadedVersion);
  }

  async function normalQuit(reason, { logDeferral = false } = {}) {
    quitState = UPDATE_QUIT_STATES.NORMAL_QUIT;
    if (logDeferral) log(`[updates] downloaded update deferred on quit: ${reason}; quitting normally`);
    await cleanup.run({ forInstall: false });
    appLifecycle.exit(0);
    return { ok: true, action: 'normal-quit', reason };
  }

  async function beginInstall({ source, initialGateComplete = false }) {
    if (!downloadedVersion || updater.isDownloaded() !== true) {
      return { ok: false, reason: 'update-not-downloaded' };
    }
    if (!actionLock.acquire(INSTALL_LOCK_VALUE)) {
      return { ok: false, reason: 'action-in-progress', message: 'An update or reset is already in progress.' };
    }
    let keepLock = false;
    try {
      if (!initialGateComplete) {
        const gate = await queueGate.check();
        if (!gate.idle) return { ok: false, reason: gate.reason || 'queue-busy', count: gate.count };
      }
      const finalGate = await queueGate.check();
      if (!finalGate.idle) return { ok: false, reason: finalGate.reason || 'queue-busy', count: finalGate.count };
      // #7582 — snapshot Orbit's data before the installer can touch it. This
      // runs after both gates and before the install claim, so a snapshot can
      // never be taken for an install that the queue gate would have refused.
      if (typeof snapshot?.run === 'function') {
        let snapshotResult;
        try {
          snapshotResult = await snapshot.run({ fromVersion: versions.current(), toVersion: downloadedVersion, reason: 'update-apply', source });
        } catch (error) {
          snapshotResult = { ok: false, failures: [asErrorMessage(error)] };
        }
        if (snapshotResult?.ok !== true) {
          const failure = snapshotResult?.failures?.[0] || 'The pre-update snapshot could not be written.';
          log(`[updates] update refused: ${failure}`);
          return { ok: false, reason: 'snapshot-failed', error: failure };
        }
      }
      await claimRequestForInstall(downloadedVersion, source);
      quitState = UPDATE_QUIT_STATES.CLEANUP_FOR_INSTALL;
      await cleanup.run({ forInstall: true });
      quitState = UPDATE_QUIT_STATES.INSTALLER_OWNED_QUIT;
      if (installCallMade) return { ok: false, reason: 'installer-already-invoked' };
      installCallMade = true;
      updater.quitAndInstall(source);
      installLockLatched = true;
      keepLock = true;
      return { ok: true, targetVersion: downloadedVersion };
    } catch (error) {
      installCallMade = false;
      quitState = UPDATE_QUIT_STATES.NORMAL;
      return { ok: false, reason: 'install-failed', error: asErrorMessage(error) };
    } finally {
      if (!keepLock) actionLock.release(INSTALL_LOCK_VALUE);
    }
  }

  async function applyDownloadedUpdate(source = 'explicit-apply') {
    return beginInstall({ source });
  }

  async function handleBeforeQuit(event) {
    if (quitState === UPDATE_QUIT_STATES.INSTALLER_OWNED_QUIT || quitState === UPDATE_QUIT_STATES.NORMAL_QUIT) {
      return { ok: true, action: 'quit-reentry-allowed', state: quitState };
    }
    event?.preventDefault?.();
    if (quitState !== UPDATE_QUIT_STATES.NORMAL) {
      return { ok: false, action: 'quit-already-in-progress', state: quitState };
    }
    if (!hasDownloadedUpdate()) return normalQuit('no-downloaded-update');

    quitState = UPDATE_QUIT_STATES.CHECKING_AUTO_QUIT;
    const firstGate = await queueGate.check();
    if (!firstGate.idle) return normalQuit(firstGate.reason || 'queue-busy', { logDeferral: true });
    const install = await beginInstall({ source: 'auto-quit', initialGateComplete: true });
    if (install.ok) return { ok: true, action: 'installer-owned-quit', targetVersion: downloadedVersion };
    return normalQuit(install.reason || 'install-not-permitted', { logDeferral: true });
  }

  async function noteProcessExit() {
    if (installLockLatched) {
      actionLock.release(INSTALL_LOCK_VALUE);
      installLockLatched = false;
    }
    if (startupOwnership) {
      await releaseStartupOwnership();
    }
  }

  return Object.freeze({
    applyDownloadedUpdate,
    claimRequestForInstall,
    consumeAtStartup,
    getJournalRecord,
    getQuitState: () => quitState,
    getRequestRecord,
    handleBeforeQuit,
    isWipeRequested,
    noteProcessExit,
    setDownloadedUpdate,
    setWipeRequested,
  });
}
