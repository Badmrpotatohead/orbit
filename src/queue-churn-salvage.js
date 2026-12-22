// Durable protection for the queue pre-pull churn shelve.  The journal is
// intentionally stored in the project's .orbit/salvage directory: a SIGKILL
// can interrupt the pre-pull dance, but it must never leave the only copy of
// project instructions or completion records in process memory.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parkWorktreePaths } from './parked-worktree-ref.js';

const JOURNAL_PREFIX = 'queue-churn-shelve-';
const JOURNAL_SUFFIX = '.json';
const JOURNAL_SCHEMA_VERSION = 1;

function safeProjectPath(projectRoot, relativePath) {
  const normalized = String(relativePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const root = resolve(projectRoot || '');
  const full = resolve(root, normalized);
  if (!normalized || (full !== root && !full.startsWith(`${root}/`) && !full.startsWith(`${root}\\`))) {
    throw new Error(`Unsafe queue churn path outside project: ${relativePath}`);
  }
  return { normalized, full };
}

function syncDirectory(directory) {
  // Directory fsync is unavailable on some Windows filesystems. The file itself
  // has already been fsynced; best-effort directory syncing improves durability
  // where the platform supports it without making valid journals fail there.
  let fd = null;
  try {
    fd = openSync(directory, 'r');
    fsyncSync(fd);
  } catch { /* platform does not support fsync on directories */ }
  finally { if (fd !== null) try { closeSync(fd); } catch { /* ignore */ } }
}

function writeDurableJson(path, value) {
  const directory = dirname(path);
  const temporaryPath = `${path}.tmp-${randomUUID()}`;
  let fd = null;
  try {
    const body = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fd = openSync(temporaryPath, 'wx', 0o600);
    writeAll(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporaryPath, path);
    syncDirectory(directory);
  } catch (error) {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
    try { rmSync(temporaryPath, { force: true }); } catch { /* keep the original error */ }
    throw error;
  }
}

function sidecarPathFor(journalPath) {
  return journalPath.replace(/\.json$/i, '.meta.json');
}

function journalDataPath(directory, timestamp) {
  const stamp = String(timestamp || new Date().toISOString()).replace(/[:.]/g, '-');
  return join(directory, `${JOURNAL_PREFIX}${stamp}-${randomUUID()}${JOURNAL_SUFFIX}`);
}

function readJournal(journalPath) {
  const parsed = JSON.parse(readFileSync(journalPath, 'utf8'));
  if (parsed?.schemaVersion !== JOURNAL_SCHEMA_VERSION || !Array.isArray(parsed?.snapshots)) {
    throw new Error('unrecognized queue churn journal format');
  }
  return parsed;
}

function snapshotsFor(projectRoot, files) {
  return files.map(file => {
    const { normalized, full } = safeProjectPath(projectRoot, file);
    const existed = existsSync(full);
    return {
      path: normalized,
      existed,
      // Base64 preserves the exact bytes of result JSON and hand-written rules.
      content: existed ? readFileSync(full).toString('base64') : null,
      encoding: 'base64',
    };
  });
}

export function createQueueChurnJournal({ projectRoot, slug, snapshots, timestamp, writeJournal = writeDurableJson } = {}) {
  const salvageDir = join(resolve(projectRoot || ''), '.orbit', 'salvage');
  const capturedAt = timestamp || new Date().toISOString();
  const safeSnapshots = Array.isArray(snapshots) ? snapshots : [];
  let journalPath = null;
  try {
    mkdirSync(salvageDir, { recursive: true, mode: 0o700 });
    journalPath = journalDataPath(salvageDir, capturedAt);
    const journal = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: 'queue-churn-shelve',
      projectSlug: String(slug || ''),
      timestamp: capturedAt,
      snapshots: safeSnapshots,
    };
    writeJournal(journalPath, journal);
    writeJournal(sidecarPathFor(journalPath), {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: 'queue-churn-shelve-metadata',
      projectSlug: String(slug || ''),
      timestamp: capturedAt,
      journal: journalPath.split(/[\\/]/).pop(),
      files: safeSnapshots.map(snapshot => ({ path: snapshot.path, existed: snapshot.existed })),
    });
    return { ok: true, journalPath, metadataPath: sidecarPathFor(journalPath), timestamp: capturedAt };
  } catch (error) {
    return { ok: false, journalPath, error: `could not persist queue churn salvage journal: ${error.message}` };
  }
}

export async function shelveQueueChurnForPrePull({
  slug,
  projectRoot,
  files = [],
  isTracked,
  runGit,
  writeJournal,
  log = () => {},
} = {}) {
  if (!files.length) return { ok: true, files: [], snapshots: [] };
  const snapshots = snapshotsFor(projectRoot, files);
  // Preserve the trackedness probe as part of the caller contract and fail
  // before parking if Git cannot classify one of the requested paths.
  const trackedFiles = [];
  const untrackedFiles = [];
  for (const snapshot of snapshots) {
    if (await isTracked(snapshot.path)) trackedFiles.push(snapshot.path);
    else untrackedFiles.push(snapshot.path);
  }

  const journal = createQueueChurnJournal({ projectRoot, slug, snapshots, writeJournal });
  if (!journal.ok) {
    return { ok: false, files, snapshots, journalPath: journal.journalPath, error: journal.error, mutationStarted: false };
  }

  const shelved = { files, snapshots, ...journal, mutationStarted: false };
  const parked = await parkWorktreePaths({
    projectRoot,
    paths: files,
    runGit,
    namespace: `queue-churn-${slug || 'project'}-${randomUUID()}`,
    message: `Orbit queue churn ${slug || 'project'}`,
  });
  if (!parked.ok) {
    return { ...shelved, ok: false, error: parked.error || parked.reason || 'could not park queue churn recovery ref' };
  }

  const parkedShelve = {
    ...shelved,
    parked: true,
    refName: parked.refName,
    commit: parked.commit,
    operatorAction: parked.operatorAction,
    mutationStarted: true,
  };
  log(`[queue-churn-salvage] parked ${parked.refName}; files=${files.join(', ')}`);

  // The recovery ref and durable journal make it safe to clean ONLY the paths
  // the caller already classified as Orbit-authored churn. A normal stash is
  // deliberately not used here: it could absorb unrelated operator work.
  const cleanupScratchRoot = join(resolve(projectRoot || ''), '.orbit', 'tmp');
  mkdirSync(cleanupScratchRoot, { recursive: true });
  const cleanupScratch = mkdtempSync(join(cleanupScratchRoot, 'queue-churn-cleanup-'));
  const cleanupIndexPath = join(cleanupScratch, 'index');
  const cleanupGit = args => runGit(args, {
    env: { GIT_INDEX_FILE: cleanupIndexPath, GIT_OPTIONAL_LOCKS: '0' },
  });

  try {
  if (trackedFiles.length) {
    // This was a genuine canonical-index breach: `git restore --staged` writes
    // the active worktree's index. Refuse pre-staged churn, then bind the
    // paired restore's staging side to cleanupScratch instead of that index.
    const staged = await runGit(['diff', '--cached', '--quiet', '--', ...trackedFiles], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    const stagedStatus = Number.isInteger(staged?.status) ? staged.status : staged?.exitCode;
    if (stagedStatus === 1) {
      return {
        ...parkedShelve,
        ok: false,
        error: `Queue churn was parked at ${parked.refName}, but tracked churn is staged and cannot be cleaned without mutating the canonical index.`,
      };
    }
    if (stagedStatus !== 0) {
      return {
        ...parkedShelve,
        ok: false,
        error: `Queue churn was parked at ${parked.refName}, but staged churn inspection failed: ${String(staged?.stderr || staged?.stdout || 'git diff --cached failed').trim().slice(0, 1000)}`,
      };
    }
    // This index is scoped to cleanupScratch, not the project worktree. It
    // lets the final status check assess HEAD versus the restored files
    // without opening the canonical index for a stat-cache refresh.
    const initialized = await runGit(['read-tree', 'HEAD'], {
      env: { GIT_INDEX_FILE: cleanupIndexPath, GIT_OPTIONAL_LOCKS: '0' },
    });
    const initializedStatus = Number.isInteger(initialized?.status) ? initialized.status : initialized?.exitCode;
    if (initializedStatus !== 0) {
      return {
        ...parkedShelve,
        ok: false,
        error: `Queue churn was parked at ${parked.refName}, but temporary-index initialization failed: ${String(initialized?.stderr || initialized?.stdout || 'git read-tree failed').trim().slice(0, 1000)}`,
      };
    }
    const cleaned = await runGit(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...trackedFiles], {
      env: { GIT_INDEX_FILE: cleanupIndexPath, GIT_OPTIONAL_LOCKS: '0' },
    });
    const cleanedStatus = Number.isInteger(cleaned?.status) ? cleaned.status : cleaned?.exitCode;
    if (cleanedStatus !== 0) {
      return {
        ...parkedShelve,
        ok: false,
        error: `Queue churn was parked at ${parked.refName}, but tracked churn cleanup failed: ${String(cleaned?.stderr || cleaned?.stdout || 'git restore failed').trim().slice(0, 1000)}`,
      };
    }
  }
  try {
    for (const file of untrackedFiles) {
      const { full } = safeProjectPath(projectRoot, file);
      if (existsSync(full)) unlinkSync(full);
    }
  } catch (error) {
    return {
      ...parkedShelve,
      ok: false,
      error: `Queue churn was parked at ${parked.refName}, but untracked churn cleanup failed: ${error.message}`,
    };
  }

  const remaining = await cleanupGit(['status', '--porcelain', '--', ...files]);
  const remainingStatus = Number.isInteger(remaining?.status) ? remaining.status : remaining?.exitCode;
  if (remainingStatus !== 0 || String(remaining?.stdout || '').trim()) {
    return {
      ...parkedShelve,
      ok: false,
      error: `Queue churn was parked at ${parked.refName}, but scoped cleanup did not leave the selected paths clean.`,
    };
  }
  return {
    ...parkedShelve,
    ok: true,
  };
  } finally {
    rmSync(cleanupScratch, { recursive: true, force: true });
  }
}

export function restoreShelvedQueueChurn(projectRoot, shelved = null, { log = () => {}, restoreFile = null } = {}) {
  if (!shelved?.snapshots?.length) return { ok: true, files: [] };
  const journalPath = shelved.journalPath || null;
  let snapshots = shelved.snapshots;
  try {
    if (journalPath) snapshots = readJournal(journalPath).snapshots;
  } catch (error) {
    const message = `could not read queue churn salvage journal ${journalPath}: ${error.message}`;
    log(`[queue-churn-salvage] ${message}`);
    return { ok: false, files: [], journalPath, error: message };
  }

  const files = [];
  const failures = [];
  for (const snapshot of snapshots) {
    let normalized = snapshot.path;
    try {
      const target = safeProjectPath(projectRoot, snapshot.path);
      normalized = target.normalized;
      files.push(normalized);
      if (typeof restoreFile === 'function') restoreFile(target, snapshot);
      else if (snapshot.existed) {
        mkdirSync(dirname(target.full), { recursive: true });
        writeDurableFile(target.full, Buffer.from(snapshot.content || '', snapshot.encoding || 'base64'));
      } else if (existsSync(target.full)) {
        unlinkSync(target.full);
      }

      const restored = existsSync(target.full);
      const expected = snapshot.existed ? Buffer.from(snapshot.content || '', snapshot.encoding || 'base64') : null;
      if ((snapshot.existed && (!restored || !readFileSync(target.full).equals(expected))) || (!snapshot.existed && restored)) {
        throw new Error('restored content did not verify');
      }
    } catch (error) {
      failures.push(`${normalized}: ${error.message}`);
    }
  }

  if (failures.length) {
    const error = `could not completely restore queue churn; journal retained at ${journalPath || 'unknown path'}: ${failures.join('; ')}`;
    log(`[queue-churn-salvage] ${error}`);
    return { ok: false, files, journalPath, error };
  }
  if (!journalPath) return { ok: true, files };

  try {
    rmSync(journalPath, { force: true });
    rmSync(sidecarPathFor(journalPath), { force: true });
    return { ok: true, files, journalPath };
  } catch (error) {
    const message = `queue churn restored but journal was retained at ${journalPath}: ${error.message}`;
    log(`[queue-churn-salvage] ${message}`);
    return { ok: false, files, journalPath, error: message };
  }
}

function writeDurableFile(path, body) {
  let fd = null;
  try {
    fd = openSync(path, 'w', 0o600);
    writeAll(fd, body);
    fsyncSync(fd);
  } finally { if (fd !== null) try { closeSync(fd); } catch { /* ignore */ } }
}

function writeAll(fd, body) {
  let offset = 0;
  while (offset < body.length) {
    const written = writeSync(fd, body, offset, body.length - offset);
    if (!written) throw new Error('short write while persisting queue churn salvage');
    offset += written;
  }
}

export function recoverOrphanedQueueChurnJournals({ projectRoot, slug = '', log = () => {} } = {}) {
  const salvageDir = join(resolve(projectRoot || ''), '.orbit', 'salvage');
  if (!existsSync(salvageDir)) return [];
  let names;
  try { names = readdirSync(salvageDir); } catch (error) {
    log(`[queue-churn-salvage] could not inspect ${salvageDir} for orphan journals: ${error.message}`);
    return [];
  }
  const results = [];
  for (const name of names.filter(entry => new RegExp(`^${JOURNAL_PREFIX}.+${JOURNAL_SUFFIX}$`).test(entry) && !entry.endsWith('.meta.json'))) {
    const journalPath = join(salvageDir, name);
    try {
      const journal = readJournal(journalPath);
      log(`[queue-churn-salvage] recovering orphan journal for ${journal.projectSlug || slug || 'unknown project'}: ${journalPath}`);
      results.push(restoreShelvedQueueChurn(projectRoot, { snapshots: journal.snapshots, journalPath }, { log }));
    } catch (error) {
      const message = `orphan queue churn journal is recoverable but could not be restored at ${journalPath}: ${error.message}`;
      log(`[queue-churn-salvage] ${message}`);
      results.push({ ok: false, journalPath, error: message });
    }
  }
  return results;
}
