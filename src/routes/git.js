// ── Git routes (Phase 2c modular split) ─────────────────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §49.
//
// Mounts git route handlers on the passed Express app:
//   GET  /git/:project/status          — branch, dirty, ahead/behind, file lists, conflict status
//   GET  /git/:project/log             — commit history (limit/offset)
//   GET  /git/:project/branches        — local branches with tracking info
//   GET  /git/:project/diff/:hash      — unified diff for a commit
//   GET  /api/git/:project/stash-list  — stash stack
//   POST /git/:project/fetch           — git fetch origin
//   POST /git/:project/pull            — git pull [origin branch]
//   POST /git/:project/checkout        — git checkout branch
//   POST /git/:project/branch          — git checkout -b name
//   POST /git/:project/stage           — git add (all or specific files)
//   POST /git/:project/unstage         — git reset HEAD (all or specific files)
//   POST /git/:project/commit          — git commit -m message
//   POST /git/:project/push            — git push (via safeFinalizeGitPush)
//   POST /git/:project/add-and-commit  — git add <dirs> && git commit && safeFinalizeGitPush
//   POST /api/git/:project/stash-drop  — drop a stash by validated SHA mapping
//   POST /api/git/:project/stash-all-pull — compatibility redirect to the automatic update
//
// What deliberately STAYS in server.js (not extracted in this phase):
//   • The conflict routes (/api/projects/:slug/conflict-state | conflict-context |
//     conflict-resolve) — they are /api/projects/* not /git/*. Per the
//     "/git/* and /api/git/* only" instruction in the Phase 2c brief.
//   • The /api/github/issues/:slug route — not a git route.
//   • Helpers shared with non-git code: runGit (also called by completion-log
//     helpers and spawn fast-paths), _gitProjectPath (also called by conflict
//     routes), safeFinalizeGitPush (also called from spawnClaudeCode auto-push).
//   • conflict-state machinery (refreshConflictState, _readConflictApolloFiles,
//     _normalizeRepoRelPath, etc.).
//
// Helpers that COULD have been extracted (validateGitBranchName, validateGitFilePath
// — only called by these 13 routes) were left in server.js to avoid touching the
// helper block. They arrive via factory params instead. A future cleanup can
// inline them into this file once the surrounding helpers also move.
//
// /git/:project/status preserves its prior behavior of reading the cached
// conflictState Map and kicking off a fresh refreshConflictState() in the
// background. Both arrive via factory params (conflictState, refreshConflictState)
// because the conflict-state machinery is also consumed by /api/projects/:slug/
// conflict-* routes that stay in server.js.
//
// /api/git/* routes use requireLocalhost because they mutate/read local repo state.

import express from 'express';
import { mountReviewMap } from './project-review-map.js';
import { createGitTabUpdates, publicGitUpdate } from '../git-tab-update.js';
import { loadProjectEntry } from '../config.js';
import { annotateDirectories, readUntrackedWarning, normalizeWarningPath, isOrbitInternalPath, untrackedCommitRefusal } from '../untracked-directory-warning.js';
import { log } from '../logger.js';
import { runGitIndexPreflight, buildGitPreflightFailureResponse } from '../git-preflight.js';
import { summarizeGitStatus } from '../git-status-summary.js';
import { getProjectRemoteHealth, normalizeGitPublishPolicy, GIT_PUBLISH_MODES } from '../git-publish-state.js';
import { patchProject as defaultPatchProject } from '../config.js';
import { resolveProjectGitPublishMetadata as defaultResolveProjectGitPublishMetadata } from '../git-inspection.js';
import { join, resolve } from 'node:path';
import { readFileSync, writeFile, writeFileSync, existsSync } from 'node:fs';
import { orbitDir, isCompletionLogExemptFile, isQueueChurnPath, partitionCompletionLogExemptFiles } from '../paths.js';
import { isStashOperationLocked, restoreStashTransactionally, withStashOperationLock } from '../stash-restore-engine.js';
import { gatherStashEvidencePack } from '../apollo-evidence-pack.js';
import { tryResolveExemptMergeConflictAsync } from '../completion-log-exempt-merge.js';
import { buildSalvageOperatorNotice, consumeSalvageNotices, describeSalvageNotice, SALVAGE_NOTICE_FILENAME } from '../startup-git-salvage-notices.js';
import { isBuildOnlyProject } from '../project-role.js';
import { rejectCredentialBearingStagePaths } from '../project-credential-guard.js';
import { getOpenHeavyOpLabels } from '../heavy-op-breadcrumb.js';
import { BACKGROUND_GIT_SCAN_MIN_GAP_MS, selectNextBackgroundGitScan } from '../background-git-scan-gate.js';
import { getBackgroundRepositoryMaintenanceGovernor } from '../background-repository-maintenance.js';
import { createGitSidebarStatusBatchController } from '../git-sidebar-status-cache.js';

const CACHE_FILE = join(orbitDir, 'git-status-cache.json');
const gitTabUpdates = createGitTabUpdates();
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes TTL

// Authoritative manifest for desktop-only git mutations. Route registrations use
// one shared middleware below, which refuses to protect paths outside this list.
const DESKTOP_ONLY_MUTATING_GIT_ROUTE_PATHS = new Set([
  '/git/:project/pull',
  '/git/:project/checkout',
  '/git/:project/branch',
  '/git/:project/stage',
  '/git/:project/commit',
  '/git/:project/push',
  '/git/:project/add-and-commit',
  '/git/:project/unstage',
  '/git/:project/ignore',
  '/git/:project/publish-policy',
]);

function samePath(left, right) {
  const a = resolve(String(left || '')).replace(/\\/g, '/');
  const b = resolve(String(right || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function canonicalCheckoutBranchMutationRefusal({
  cwd,
  canonicalRoot,
  canonicalBranch = 'master',
  requestedBranch = null,
  createsBranch = false,
} = {}) {
  if (!canonicalRoot || !cwd || !samePath(cwd, canonicalRoot)) return null;
  const expected = String(canonicalBranch || 'master').replace(/^refs\/heads\//, '');
  if (!createsBranch && String(requestedBranch || '') === expected) return null;
  return Object.freeze({
    code: 'CANONICAL_CHECKOUT_BRANCH_MUTATION_REFUSED',
    error: createsBranch
      ? `Orbit will not create or switch branches in its live canonical checkout. Create the branch in an isolated worktree; this checkout must remain on ${expected}.`
      : `Orbit will not switch its live canonical checkout to ${requestedBranch}. This checkout must remain on ${expected}; use an isolated worktree instead.`,
    canonicalBranch: expected,
  });
}

// In-memory cache of project git statuses: Map<slug, statusData>
let gitStatusCache = new Map();
// Map to track when each project's cache was last refreshed: Map<slug, timestamp>
const gitStatusUpdatedAt = new Map();

// Helper to load cache from disk at startup
function loadGitStatusCache() {
  try {
    if (existsSync(CACHE_FILE)) {
      const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      gitStatusCache = new Map(Object.entries(data));
      // Pre-populate updatedAt for loaded entries as fresh (now) so they aren't immediately refreshed on startup
      const now = Date.now();
      let index = 0;
      for (const slug of gitStatusCache.keys()) {
        // Stagger future refreshes slightly (e.g., 20 seconds apart) after TTL expires so they don't block
        gitStatusUpdatedAt.set(slug, now + (index * 20000));
        index++;
      }
      log(`[git-status-cache] Loaded ${gitStatusCache.size} project statuses from disk.`);
    }
  } catch (err) {
    // A torn async write can leave a partial JSON document behind. Treat that
    // cache as disposable: clear its in-memory freshness state and replace it
    // with an empty document so subsequent route reads rebuild normally.
    gitStatusCache = new Map();
    gitStatusUpdatedAt.clear();
    if (err instanceof SyntaxError) {
      log(`[git-status-cache] Corrupt status cache discarded; rebuilding: ${err.message}`);
      writeFile(CACHE_FILE, '{}', 'utf8', writeErr => {
        if (writeErr) log(`[git-status-cache] Error rebuilding status cache: ${writeErr.message}`);
      });
    } else {
      log(`[git-status-cache] Error loading status cache: ${err.message}`);
    }
  }
}

// Helper to save cache to disk asynchronously (never blocks event loop)
function saveGitStatusCache() {
  try {
    const obj = Object.fromEntries(gitStatusCache);
    writeFile(CACHE_FILE, JSON.stringify(obj, null, 2), 'utf8', (err) => {
      if (err) {
        log(`[git-status-cache] Error writing status cache: ${err.message}`);
      }
    });
  } catch (err) {
    log(`[git-status-cache] Error preparing status cache: ${err.message}`);
  }
}

// Load cache immediately when module is imported
loadGitStatusCache();

// Background sequential refresh queue
const refreshQueue = [];
let isProcessingQueue = false;
const queuedSlugs = new Set();
let lastBackgroundScanStartedAt = 0;
let backgroundScanRetryTimer = null;
let backgroundScanPausedForLaunch = false;
const backgroundRepositoryMaintenance = getBackgroundRepositoryMaintenanceGovernor({ log });

function queueRefresh(slug, cwd, runGit, conflictState, refreshConflictState, projectConfig = {}) {
  if (queuedSlugs.has(slug)) {
    return false; // Already queued or running
  }
  queuedSlugs.add(slug);
  refreshQueue.push({ slug, cwd, runGit, conflictState, refreshConflictState, projectConfig });

  // Trigger processing
  processNextInQueue();
  return true;
}

function scheduleBackgroundScanRetry(delayMs) {
  if (backgroundScanRetryTimer || refreshQueue.length === 0) return;
  backgroundScanRetryTimer = setTimeout(() => {
    backgroundScanRetryTimer = null;
    processNextInQueue();
  }, Math.max(1, Number(delayMs) || BACKGROUND_GIT_SCAN_MIN_GAP_MS));
  backgroundScanRetryTimer.unref?.();
}

// Exactly one repository is scanned at a time, no sooner than
// BACKGROUND_GIT_SCAN_MIN_GAP_MS after the previous scan started, and never
// while another project's agent spawn is in flight. See
// src/background-git-scan-gate.js for the admission rules.
async function processNextInQueue() {
  if (isProcessingQueue || refreshQueue.length === 0) {
    return;
  }

  const { index, plan } = selectNextBackgroundGitScan(refreshQueue, {
    launchLabels: getOpenHeavyOpLabels(),
    lastScanStartedAtMs: lastBackgroundScanStartedAt,
    nowMs: Date.now(),
  });
  if (index < 0 || plan.action !== 'run') {
    // Logged on the transition only; a long spawn re-tests admission every
    // second or two and must not fill the log with the same line.
    if (plan.reason === 'agent-launch-in-progress' && !backgroundScanPausedForLaunch) {
      backgroundScanPausedForLaunch = true;
      log(`[git-status-cache] Background refresh paused during agent launch (${refreshQueue.length} project(s) waiting)`);
    }
    scheduleBackgroundScanRetry(plan.delayMs);
    return;
  }
  backgroundScanPausedForLaunch = false;

  isProcessingQueue = true;
  lastBackgroundScanStartedAt = Date.now();

  const { slug, cwd, runGit, conflictState, refreshConflictState, projectConfig } = refreshQueue.splice(index, 1)[0];

  backgroundRepositoryMaintenance.enqueue(
    `git-status-refresh:${slug}`,
    async () => {
      try {
        const observedUpdate = gitTabUpdates.get(cwd);
        if (observedUpdate?.state === 'running') return;
        log(`[git-status-cache] Background refreshing git status for: ${slug}`);
        const status = await summarizeGitStatus(runGit, cwd, { includeAheadBehind: true });
        const remoteHealth = await getProjectRemoteHealth({
          cwd,
          runGit: (args, dir, options) => runGit(args, dir, options),
        });
        if (gitTabUpdates.get(cwd) !== observedUpdate || observedUpdate?.state === 'running') return;

        if (status.isRepo) {
          const currentConflict = conflictState.get(slug) || { status: 'clean', files: [], checkedAt: null };
          await refreshConflictState(slug, cwd).catch(err => {
            log(`[git-conflict] ${slug}: ${err.message}`);
          });

          const payload = buildGitStatusPayload(status, currentConflict.status, remoteHealth, projectConfig);
          gitStatusCache.set(slug, payload);
          gitStatusUpdatedAt.set(slug, Date.now());
          saveGitStatusCache();
          log(`[git-status-cache] Background refresh complete for ${slug} (dirty: ${payload.dirty})`);
        } else {
          gitStatusCache.set(slug, { isRepo: false });
          gitStatusUpdatedAt.set(slug, Date.now());
          saveGitStatusCache();
        }
      } catch (err) {
        log(`[git-status-cache] Error background refreshing ${slug}: ${err.message}`);
      } finally {
        queuedSlugs.delete(slug);
        isProcessingQueue = false;
        scheduleBackgroundScanRetry(BACKGROUND_GIT_SCAN_MIN_GAP_MS);
      }
    },
    { taskType: 'git-status-refresh', project: slug },
  );
}

// Invalidation helper
function invalidateCache(slug) {
  gitStatusCache.delete(slug);
  gitStatusUpdatedAt.delete(slug);
  saveGitStatusCache();
  log(`[git-status-cache] Invalidated cache for project: ${slug}`);
}

function invalidateStashCaches(cwd) {
  stashListCache.delete(cwd);
  stashMetadataCache.delete(cwd);
}

function buildGitStatusPayload(status, conflictStatus, remoteHealth = null, projectConfig = {}) {
  const changedEntries = Array.isArray(status.entries) && status.entries.length
    ? status.entries
    : [
        ...status.staged.map(entry => ({ ...entry, kind: 'staged' })),
        ...status.modified.map(entry => ({ ...entry, kind: 'modified' })),
        ...status.untracked.map(entry => ({ ...entry, kind: 'untracked' })),
        ...status.conflicts.map(entry => ({ ...entry, kind: 'conflict' })),
      ];

  // The Git view needs the complete dirty state, but the sidebar dot is an
  // attention signal rather than a safety gate. Suppress only files that are
  // already established as routine Orbit bookkeeping churn there.
  const sidebarDirty = changedEntries.some((entry) => {
    const file = entry?.file;
    return !isCompletionLogExemptFile(file) && !isQueueChurnPath(file);
  });

  return {
    isRepo: true,
    branch: status.branch,
    dirty: status.dirty,
    sidebarDirty,
    ahead: remoteHealth?.fetchStatus?.ok ? remoteHealth.ahead : null,
    behind: remoteHealth?.fetchStatus?.ok ? remoteHealth.behind : null,
    upstreamRef: remoteHealth?.upstreamRef || status.upstreamRef || null,
    remoteHealth,
    publishPolicy: normalizeGitPublishPolicy(projectConfig),
    staged: status.staged,
    modified: status.modified,
    untracked: status.untracked,
    conflicts: status.conflicts,
    stagedFiles: status.staged,
    unstagedFiles: status.modified,
    untrackedFiles: status.untracked,
    conflictedFiles: status.conflicts,
    changedFiles: changedEntries,
    dirtyFiles: changedEntries.map(entry => entry.file),
    dirtyCount: new Set(changedEntries.map(entry => entry.file)).size,
    totalDirtyFiles: new Set(changedEntries.map(entry => entry.file)).size,
    stagedCount: status.stagedCount ?? status.staged.length,
    modifiedCount: status.modifiedCount ?? status.modified.length,
    untrackedCount: status.untrackedCount ?? status.untracked.length,
    conflictCount: status.conflictCount ?? status.conflicts.length,
    conflictStatus,
  };
}

const STASH_LIST_CACHE_MS = 1500;
const STASH_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const STASH_REF_RE = /^stash@\{\d+\}$/;
const stashListCache = new Map();
const STASH_METADATA_CACHE_MS = 1500;
const stashMetadataCache = new Map();

function setNoStore(res) {
  res.set('Cache-Control', 'no-store, max-age=0');
}

async function ensureGitIndexWritable(cwd, res) {
  const preflight = await runGitIndexPreflight(cwd);
  if (preflight.ok) return true;
  res.status(423).json(buildGitPreflightFailureResponse(cwd, preflight));
  return false;
}

const GIT_FAILURE_MESSAGE_MAX_LENGTH = 600;
const GIT_FAILURE_BLOCKING_FILES_MAX = 12;

function boundedFirstGitErrorLine(stderr) {
  const firstLine = stderr.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  if (firstLine.length <= GIT_FAILURE_MESSAGE_MAX_LENGTH) return firstLine;
  return `${firstLine.slice(0, GIT_FAILURE_MESSAGE_MAX_LENGTH - 1).trimEnd()}…`;
}

function localChangesWouldBeOverwritten(stderr) {
  return /(?:local changes to the following files|untracked working tree files) would be overwritten by merge/i.test(stderr);
}

function pullBlockingFiles(stderr) {
  const files = [];
  let inBlock = false;
  for (const line of String(stderr || '').split(/\r?\n/)) {
    if (localChangesWouldBeOverwritten(line)) {
      inBlock = true;
    } else if (inBlock) {
      if (/^\s+\S/.test(line)) files.push(line.trim());
      else inBlock = false;
    }
  }
  return [...new Set(files)];
}

export function gitCommandFailure(label, result, fallbackError, { blockingFiles = [] } = {}) {
  const stderr = String(result?.stderr || '').trim();
  const stdout = String(result?.stdout || '').trim();
  const parsedFiles = pullBlockingFiles(stderr);
  const files = parsedFiles.length ? parsedFiles : (Array.isArray(blockingFiles) ? blockingFiles.filter(Boolean) : []);
  const localChangesBlockPull = label === 'git pull' && files.length > 0 && localChangesWouldBeOverwritten(stderr);
  const visibleFiles = files.slice(0, GIT_FAILURE_BLOCKING_FILES_MAX);
  const remainingFileCount = files.length - visibleFiles.length;
  const message = localChangesBlockPull
    ? `Pull did not run: local changes would be overwritten by merge. Blocking files: ${visibleFiles.join(', ')}${remainingFileCount ? ` (+${remainingFileCount} more)` : ''}. Use Review & Commit, or explicitly choose Stash All & Pull to temporarily save and restore them.`
    : (boundedFirstGitErrorLine(stderr) || fallbackError);
  return {
    error: fallbackError,
    message,
    code: 'GIT_COMMAND_FAILED',
    command: label,
    exitCode: result?.code ?? null,
    stderr,
    stdout,
    ...(localChangesBlockPull ? { pullBlockedByLocalChanges: { files: visibleFiles, remainingFileCount } } : {})
  };
}

function porcelainFiles(stdout) {
  return String(stdout || '').split(/\r?\n/)
    .filter(line => line.length >= 4)
    .map(line => line.slice(3).trim())
    .filter(Boolean);
}

/**
 * Pull while preserving a local completion-log append. This is deliberately
 * narrower than a general autostash: source changes retain the manual pull's
 * existing behavior and are never stashed or auto-resolved here.
 */
export async function pullWithCompletionLogSafePath({
  runGit,
  cwd,
  args,
  stashMessage = null,
  restoreStash = restoreStashTransactionally,
  resolveExemptConflict = tryResolveExemptMergeConflictAsync,
  withStashOperation = withStashOperationLock,
  onStalePark = null,
}) {
  const git = async (gitArgs, timeoutMs) => {
    const result = await runGit(gitArgs, cwd, { timeoutMs });
    return { ...result, status: result.status ?? result.code };
  };
  const initialStatus = await git(['status', '--porcelain'], 5_000);
  if (initialStatus.code !== 0) return { ok: false, result: initialStatus };

  const { onlyExempt, nonExempt } = partitionCompletionLogExemptFiles(porcelainFiles(initialStatus.stdout));
  // Preserve the former manual-pull behavior unless every dirty file is an
  // append-only completion log. In particular, never hide source changes.
  if (!onlyExempt) {
    const result = await git(args, 45_000);
    if (result.code === 0) return { ok: true, result };
    const resolved = await resolveExemptConflict(git);
    const collidingFiles = pullBlockingFiles(result.stderr);
    return resolved.resolved ? { ok: true, result, resolved } : { ok: false, result, blockingFiles: collidingFiles.length ? collidingFiles : nonExempt };
  }

  return withStashOperation(cwd, async () => {
    const message = stashMessage || `[orbit-autostash origin=manual-pull] ${new Date().toISOString()}`;
    const stash = await git(['stash', 'push', '--include-untracked', '-m', message], 10_000);
    if (stash.code !== 0) return { ok: false, result: stash };

    const pull = await git(args, 45_000);
    const resolved = pull.code !== 0 ? await resolveExemptConflict(git) : null;
    if (pull.code !== 0 && !resolved?.resolved) {
      // A failed pull must not strand the user's completion entry in Orbit's
      // temporary stash, even though the route still reports Pull failed.
      const restore = await restoreStash({ projectPath: cwd, runGit: git, guardContext: 'manual-pull', onStalePark });
      return { ok: false, result: pull, restore };
    }

    const restore = await restoreStash({ projectPath: cwd, runGit: git, guardContext: 'manual-pull', onStalePark });
    if (!restore.success) {
      return {
        ok: false,
        result: {
          code: 1,
          stdout: '',
          stderr: restore.error || 'Pull succeeded but Orbit could not safely restore the completion-log stash.',
        },
        restore,
      };
    }
    return { ok: true, result: pull, resolved, restore };
  });
}

function stashRecoveryPayload({ stashRef = 'stash@{0}', stashSha = '', files = [], restore = null } = {}) {
  return {
    required: true,
    stashRef,
    stashSha,
    files,
    code: restore?.code || 'STASH_RESTORE_FAILED',
    conflictedFiles: restore?.conflictedFiles || [],
    unsupportedFiles: restore?.unsupportedFiles || [],
    unsafeUntrackedFiles: restore?.unsafeUntrackedFiles || [],
    restoredFiles: restore?.restoredFiles || [],
    message: restore?.message || restore?.error || 'Orbit could not automatically restore the saved work.',
  };
}

async function findStashRefBySha(git, stashSha) {
  const list = await git(['stash', 'list', '--format=%gd%x1f%H%x1f%gs'], 10_000);
  if (list.code !== 0) {
    return { ok: false, result: list, stashRef: '', stashSha };
  }
  const match = String(list.stdout || '').split(/\r?\n/).map(line => {
    const [ref, sha, message] = line.split('\x1f');
    return { ref: String(ref || '').trim(), sha: String(sha || '').trim().toLowerCase(), message: String(message || '').trim() };
  }).find(stash => stash.sha === stashSha && STASH_REF_RE.test(stash.ref));
  return match
    ? { ok: true, stashRef: match.ref, stashSha: match.sha, stashMessage: match.message }
    : { ok: false, stashRef: '', stashSha };
}

/**
 * Explicit Git-tab recovery path for a dirty pull. Unlike the normal pull path,
 * this operation is user initiated and intentionally saves every tracked and
 * untracked worktree change before pulling, then restores that exact stash.
 */
export async function stashAllAndPull({
  runGit,
  cwd,
  args = ['pull', '--no-rebase'],
  stashMessage = '[orbit-autostash origin=git-tab-stash-all-pull] explicit user recovery',
  restoreStash = restoreStashTransactionally,
  withStashOperation = withStashOperationLock,
  onStalePark = null,
} = {}) {
  const git = async (gitArgs, timeoutMs) => {
    const result = await runGit(gitArgs, cwd, { timeoutMs });
    return { ...result, code: result?.code ?? result?.status ?? -1, status: result?.status ?? result?.code ?? -1 };
  };

  const operation = await withStashOperation(cwd, async () => {
    const initialStatus = await git(['status', '--porcelain'], 5_000);
    if (initialStatus.code !== 0) return { ok: false, phase: 'status', result: initialStatus, stashed: false };
    const files = porcelainFiles(initialStatus.stdout);

    // A clean worktree needs no temporary stash. Pull directly so an existing
    // unrelated stash can never be mistaken for one created by this operation.
    if (files.length === 0) {
      const pull = await git(args, 45_000);
      return { ok: pull.code === 0, phase: pull.code === 0 ? 'complete' : 'pull', result: pull, stashed: false, files };
    }

    const beforeStash = await git(['rev-parse', '--verify', '--quiet', 'refs/stash'], 10_000);
    const beforeStashSha = beforeStash.code === 0 ? String(beforeStash.stdout || '').trim().toLowerCase() : '';
    const stash = await git(['stash', 'push', '--include-untracked', '-m', stashMessage], 15_000);
    if (stash.code !== 0) return { ok: false, phase: 'stash', result: stash, stashed: false, files };

    const afterStash = await git(['rev-parse', '--verify', '--quiet', 'refs/stash'], 10_000);
    const stashSha = afterStash.code === 0 ? String(afterStash.stdout || '').trim().toLowerCase() : '';
    if (!stashSha) {
      const restore = {
        success: false,
        code: 'STASH_IDENTITY_UNAVAILABLE',
        stashRef: 'stash@{0}',
        stashSha: '',
        error: 'Orbit created a labelled stash but could not verify its SHA. Pull was not attempted.',
      };
      return {
        ok: false,
        phase: 'stash-identity',
        result: afterStash,
        stashed: true,
        files,
        restore,
        recovery: stashRecoveryPayload({ stashRef: 'stash@{0}', files, restore }),
      };
    }

    // If another process cleaned the worktree between status and stash push,
    // Git exits successfully without creating a stash. Do not restore or expose
    // an older stash; simply continue with the pull.
    if (stashSha === beforeStashSha) {
      const pull = await git(args, 45_000);
      return { ok: pull.code === 0, phase: pull.code === 0 ? 'complete' : 'pull', result: pull, stashed: false, files: [] };
    }

    const restoreCreatedStash = async () => {
      const identity = await findStashRefBySha(git, stashSha);
      if (!identity.ok) {
        return {
          success: false,
          code: 'STASH_NOT_FOUND',
          stashRef: '',
          stashSha,
          error: identity.result
            ? gitErrorText(identity.result, `Saved stash ${stashSha} could not be located for restoration.`)
            : `Saved stash ${stashSha} is no longer present in the stash stack.`,
        };
      }
      return restoreStash({
        projectPath: cwd,
        stashRef: identity.stashRef,
        runGit: git,
        guardContext: 'git-tab-stash-all-pull',
        onStalePark,
      });
    };

    const pull = await git(args, 45_000);
    const restore = await restoreCreatedStash();
    if (!restore.success) {
      const stashRef = restore.stashRef || (await findStashRefBySha(git, stashSha)).stashRef || '';
      return {
        ok: false,
        phase: pull.code === 0 ? 'restore-after-pull' : 'restore-after-pull-failure',
        result: pull,
        stashed: true,
        files,
        restore,
        recovery: stashRecoveryPayload({ stashRef, stashSha, files, restore }),
      };
    }
    if (restore.parked) {
      return {
        ok: pull.code === 0,
        phase: pull.code === 0 ? 'complete' : 'pull',
        result: pull,
        stashed: true,
        files,
        restore,
        parked: true,
        workRestored: false,
      };
    }
    if (pull.code !== 0) {
      return { ok: false, phase: 'pull', result: pull, stashed: true, files, restore, workRestored: true };
    }
    return { ok: true, phase: 'complete', result: pull, stashed: true, files, restore, workRestored: true };
  });

  if (operation?.success === false && operation?.code === 'STASH_BUSY') {
    return { ok: false, phase: 'lock', result: operation, stashed: false };
  }
  return operation;
}

function gitErrorText(result, fallback = 'Git command failed.') {
  return String(result?.stderr || result?.stdout || fallback).trim() || fallback;
}

function validateStashSha(stashSha) {
  const value = typeof stashSha === 'string' ? stashSha.trim() : '';
  return STASH_SHA_RE.test(value) ? value.toLowerCase() : null;
}

function validateStashMessage(stashMessage) {
  if (stashMessage === undefined || stashMessage === null) return '';
  if (typeof stashMessage !== 'string') return null;
  const value = stashMessage.trim();
  if (value.length > 500) return null;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) return null;
  return value;
}

function parseStashList(stdout) {
  return String(stdout || '').split(/\r?\n/).filter(Boolean).map(line => {
    const [ref, sha, message = '', createdAt = ''] = line.split('\x1f');
    const createdAtSeconds = Number(createdAt);
    return {
      ref: String(ref || '').trim(),
      sha: String(sha || '').trim().toLowerCase(),
      message: String(message || '').trim(),
      createdAt: Number.isFinite(createdAtSeconds) && createdAtSeconds > 0
        ? new Date(createdAtSeconds * 1000).toISOString()
        : null,
    };
  }).filter(item => STASH_REF_RE.test(item.ref) && STASH_SHA_RE.test(item.sha));
}

async function getStashList(runGit, cwd, { force = false } = {}) {
  const key = cwd;
  const now = Date.now();
  const cached = stashListCache.get(key);
  if (!force && cached && now - cached.ts < STASH_LIST_CACHE_MS) return cached;

  const result = await runGit(['stash', 'list', '--format=%gd%x1f%H%x1f%gs%x1f%ct'], cwd);
  const payload = {
    ts: now,
    result,
    stashes: result.code === 0 ? parseStashList(result.stdout) : [],
  };
  stashListCache.set(key, payload);
  return payload;
}

function parseStashStat(stdout) {
  const statText = String(stdout || '').trim();
  if (!statText) return { statText: '', files: [] };
  const files = statText.split(/\r?\n/)
    .map(line => {
      const match = line.match(/^\s*(.+?)\s+\|\s+\d+/);
      return match ? String(match[1] || '').trim() : '';
    })
    .filter(Boolean);
  return { statText, files };
}

function classifyStashShowFailure(result) {
  const stderr = String(result?.stderr || '').trim();
  const stdout = String(result?.stdout || '').trim();
  const combined = [stderr, stdout].filter(Boolean).join('\n');
  const lowered = combined.toLowerCase();

  if (/timed out|timeout/i.test(combined) || (result?.code === -1 && /timed out|timeout/i.test(lowered))) {
    return { status: 504, code: 'GIT_TIMEOUT', error: 'Unable to load file list: command timed out.' };
  }
  if (/index\.lock|could not lock|unable to create .*\.lock|another git process|resource busy|lock file/i.test(combined)) {
    return { status: 423, code: 'GIT_LOCKED', error: 'Unable to load file list: repository is locked.' };
  }
  if (/permission denied|eacces|access is denied/i.test(combined)) {
    return { status: 403, code: 'GIT_PERMISSION_DENIED', error: 'Unable to load file list: permission denied.' };
  }
  if (/not a git repository|unable to read current working directory|could not read from the repository/i.test(combined)) {
    return { status: 404, code: 'GIT_REPOSITORY_UNAVAILABLE', error: 'Unable to load file list: repository is unavailable.' };
  }
  if (/unknown revision|bad revision|ambiguous argument|needed a single revision|not a valid object name|does not exist|could not resolve/i.test(combined)) {
    return { status: 404, code: 'STASH_NOT_FOUND', error: 'Unable to load file list: stash reference no longer exists.' };
  }
  return { status: 500, code: 'GIT_COMMAND_FAILED', error: 'Unable to load file list: Git command failed.' };
}

async function getStashMetadata(runGit, cwd, { force = false } = {}) {
  const key = cwd;
  const now = Date.now();
  const cached = stashMetadataCache.get(key);
  if (!force && cached && now - cached.ts < STASH_METADATA_CACHE_MS) return cached;

  const labelBase = String(cwd || '').split(/[\\/]/).pop() || 'project';
  const revParse = await runGit(['rev-parse', '--verify', '--quiet', 'stash@{0}^{commit}'], cwd, {
    timeoutMs: 5000,
    label: `git-stash-resolve:${labelBase}`,
  });
  if (revParse.code !== 0) {
    const payload = {
      ts: now,
      result: revParse,
      ok: false,
      isRepo: true,
      code: 'STASH_NOT_FOUND',
      error: 'Unable to load file list: stash reference no longer exists.',
      statText: '',
      files: [],
      stashSha: '',
      stashRef: 'stash@{0}',
      empty: true,
    };
    stashMetadataCache.set(key, payload);
    return payload;
  }

  const stashSha = String(revParse.stdout || '').trim();
  const showResult = await runGit(['stash', 'show', '--stat', '--no-color', 'stash@{0}'], cwd, {
    timeoutMs: 10_000,
    label: `git-stash-show-stat:${labelBase}`,
  });
  const verifyResult = await runGit(['rev-parse', '--verify', '--quiet', 'stash@{0}^{commit}'], cwd, {
    timeoutMs: 5000,
    label: `git-stash-verify:${labelBase}`,
  });
  if (verifyResult.code !== 0) {
    const failure = classifyStashShowFailure(verifyResult);
    const payload = {
      ts: now,
      result: verifyResult,
      ok: false,
      isRepo: true,
      code: failure.code,
      error: failure.error,
      statText: '',
      files: [],
      stashSha,
      stashRef: 'stash@{0}',
      empty: true,
    };
    stashMetadataCache.set(key, payload);
    return payload;
  }
  if (String(verifyResult.stdout || '').trim() !== stashSha) {
    const payload = {
      ts: now,
      result: showResult,
      ok: false,
      isRepo: true,
      code: 'STASH_MOVED',
      error: 'Unable to load file list: stash reference moved while loading metadata.',
      statText: '',
      files: [],
      stashSha,
      stashRef: 'stash@{0}',
      empty: true,
    };
    stashMetadataCache.set(key, payload);
    return payload;
  }

  if (showResult.code !== 0) {
    const failure = classifyStashShowFailure(showResult);
    const payload = {
      ts: now,
      result: showResult,
      ok: false,
      isRepo: true,
      code: failure.code,
      error: failure.error,
      statText: '',
      files: [],
      stashSha,
      stashRef: 'stash@{0}',
      empty: true,
    };
    stashMetadataCache.set(key, payload);
    return payload;
  }

  const { statText, files } = parseStashStat(showResult.stdout);
  const payload = {
    ts: now,
    result: showResult,
    ok: true,
    isRepo: true,
    code: 'OK',
    error: '',
    statText,
    files,
    stashSha,
    stashRef: 'stash@{0}',
    empty: !statText || files.length === 0,
  };
  stashMetadataCache.set(key, payload);
  return payload;
}

export function mountGitRoutes({
  app,
  runGit,
  _gitProjectPath,
  isAllowlistedGitProjectPath = () => true,
  getProjectDisplayName = (slug) => slug,
  requireLocalhost = (_req, _res, next) => next(),
  validateGitBranchName,
  validateGitFilePath,
  safeFinalizeGitPush,
  conflictState,           // Map<slug, { status, files, checkedAt }> — owned by server.js
  refreshConflictState,    // async (slug, projectPath) => state — owned by server.js
  config,                  // Global config object passed to inspect project status
  isAgentActive = (slug) => false,
  _queuePausedReasons,
  setQueuePauseState,
  broadcastDeployEvent,
  reconcileStaleStashPauseWithLiveGit,
  getRelayStatus = () => ({ nodes: [] }),
  getLocalNodeName = () => null,
  ensureGitIndexWritableForRoute = ensureGitIndexWritable,
  gitTabUpdatesForRoute = gitTabUpdates,
  invalidateGitCacheForRoute = invalidateCache,
  invalidateStashCachesForRoute = invalidateStashCaches,
  resolveProjectGitPublishMetadataForRoute = defaultResolveProjectGitPublishMetadata,
  patchProjectForRoute = defaultPatchProject,
  loadProjectEntryForRoute = loadProjectEntry,
  notifyStaleOverlayPark = null,
  protectedCanonicalCheckout = null,
}) {
  mountReviewMap({ app, requireLocalhost, resolveProject: _gitProjectPath, allowed: isAllowlistedGitProjectPath, displayName: getProjectDisplayName, stateDir: join(orbitDir, "review-maps") });
  const sidebarStatusBatch = createGitSidebarStatusBatchController({ ttlMs: CACHE_TTL_MS });
  const requireLocalhostForDesktopMutation = (req, res, next) => {
    if (!DESKTOP_ONLY_MUTATING_GIT_ROUTE_PATHS.has(req.route?.path)) {
      return res.status(500).json({ error: 'Git mutation route is missing from the desktop-only route manifest.' });
    }
    return requireLocalhost(req, res, next);
  };
  const rejectBuildOnlyMutation = (req, res, next) => {
    const slug = req.params?.project;
    if (!isBuildOnlyProject(config?.projects?.[slug])) return next();
    return res.status(409).json({
      error: `Project '${slug}' is build-only on this node. Repository authoring operations are disabled.`,
      code: 'BUILD_ONLY_PROJECT',
    });
  };
  // GET /api/git/sidebar-statuses
  //
  // Cross-project badges are a cache observation surface, not an interactive
  // Git command. A cold dashboard request receives pending placeholders and
  // admits at most two projects into the existing sequential background queue.
  // The explicit /git/:project/status route below retains its live-refresh
  // behavior for the Git panel.
  app.get('/api/git/sidebar-statuses', requireLocalhost, (_req, res) => {
    setNoStore(res);
    const projects = Object.entries(config?.projects || {}).map(([slug, projectConfig]) => ({
      slug,
      cwd: _gitProjectPath(slug),
      projectConfig,
    }));
    const payload = sidebarStatusBatch.read({
      projects,
      getCached: slug => gitStatusCache.get(slug),
      getUpdatedAt: slug => gitStatusUpdatedAt.get(slug),
      isObservationPending: slug => queuedSlugs.has(slug),
      scheduleObservation: ({ slug, cwd, projectConfig }) => {
        // This endpoint owns no more than two outstanding cold/stale project
        // observations, even if a caller hammers it faster than Git completes.
        if (queuedSlugs.size >= 2) return false;
        return queueRefresh(slug, cwd, runGit, conflictState, refreshConflictState, projectConfig);
      },
    });
    res.json(payload);
  });
  // GET /api/git/startup-salvage-notices — #6066
  //
  // The launcher's startup sync (scripts/git-sync-with-safety.sh) parks unpushed
  // commits on a salvage branch before it moves this checkout. It runs before
  // the server exists, so it leaves a JSONL notice behind instead of an event.
  // The dashboard drains it on load rather than the server broadcasting at boot:
  // at boot there is no SSE client connected yet, so a broadcast would announce
  // the salvage to nobody — which is exactly the failure this prompt is fixing.
  //
  // Reading is destructive on purpose. The salvage BRANCH is the durable record;
  // this file only carries the "tell someone" duty, and a notice replayed on
  // every dashboard load forever is noise.
  app.get('/api/git/startup-salvage-notices', requireLocalhost, (_req, res) => {
    setNoStore(res);
    try {
      const notices = consumeSalvageNotices({ noticePath: join(orbitDir, SALVAGE_NOTICE_FILENAME) });
      for (const notice of notices) {
        log(`[startup-git] ${describeSalvageNotice(notice)} (${notice.cwd || 'unknown checkout'})`);
      }
      res.json({
        notices: notices.map(notice => ({
          ...notice,
          message: describeSalvageNotice(notice),
          operatorNotice: buildSalvageOperatorNotice(notice),
        })),
      });
    } catch (err) {
      log(`[startup-git] could not read salvage notices: ${err?.message || err}`);
      res.json({ notices: [], error: err?.message || String(err) });
    }
  });

  // GET /git/:project/status
  app.get('/git/:project/status', async function gitStatusHandler(req, res) {
    setNoStore(res);
    const { project: slug } = req.params;
    const bypassCache = req.query.refresh === 'true';
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const update = gitTabUpdatesForRoute.get(cwd);
    if (update?.state === 'running') return res.json({ isRepo: true, update: publicGitUpdate(update) });

    if (!bypassCache) {
      const cached = gitStatusCache.get(slug);
      if (cached) {
        res.json({ ...cached, update: publicGitUpdate(gitTabUpdatesForRoute.get(cwd)) });
        // Queue a throttled background refresh only if TTL has expired AND the project is active
        const lastUpdated = gitStatusUpdatedAt.get(slug) || 0;
        const projectConfig = config?.projects?.[slug];
        const isActive = projectConfig && projectConfig.status === 'active';
        if (isActive && Date.now() - lastUpdated > CACHE_TTL_MS && !isAgentActive(slug)) {
          queueRefresh(slug, cwd, runGit, conflictState, refreshConflictState, projectConfig);
        }
        return;
      }
    }

    log(`[git-status-cache] Cache miss or explicit refresh for ${slug}. Running inline fetch.`);
    const projectConfig = config?.projects?.[slug] || {};
    const [status, remoteHealth] = await Promise.all([
      summarizeGitStatus(runGit, cwd, { includeAheadBehind: true }),
      getProjectRemoteHealth({
        cwd,
        runGit: (args, dir, options) => runGit(args, dir, options),
        forceRefresh: bypassCache,
      }),
    ]);
    const activeUpdate = gitTabUpdatesForRoute.get(cwd);
    if (activeUpdate?.state === 'running') return res.json({ isRepo: true, update: publicGitUpdate(activeUpdate) });
    // An update may have started and exited while the probes were awaiting.
    // Discard that mixed observation and sample the settled checkout again.
    if (activeUpdate !== update) return gitStatusHandler({ ...req, query: { ...req.query, refresh: 'true' } }, res);
    if (!status.isRepo) {
      const payload = { isRepo: false };
      gitStatusCache.set(slug, payload);
      gitStatusUpdatedAt.set(slug, Date.now());
      saveGitStatusCache();
      return res.json(payload);
    }

    const currentConflict = conflictState.get(slug) || { status: 'clean', files: [], checkedAt: null };
    void refreshConflictState(slug, cwd).catch(err => {
      log(`[git-conflict] ${slug}: ${err.message}`);
    });
    
    const payload = buildGitStatusPayload(status, currentConflict.status, remoteHealth, projectConfig);

    payload.update = publicGitUpdate(gitTabUpdatesForRoute.get(cwd));

    gitStatusCache.set(slug, payload);
    gitStatusUpdatedAt.set(slug, Date.now());
    saveGitStatusCache();
    res.json(payload);
  });

  // GET /api/git/:project/stash-list
  app.get('/api/git/:project/stash-list', requireLocalhost, async (req, res) => {
    setNoStore(res);
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });

    const revParse = await runGit(['rev-parse', '--git-dir'], cwd);
    if (revParse.code !== 0) return res.json({ ok: true, isRepo: false, stashes: [] });

    const payload = await getStashList(runGit, cwd);
    if (payload.result.code !== 0) {
      return res.status(500).json({
        ok: false,
        error: gitErrorText(payload.result, 'Failed to list stashes.'),
        code: 'GIT_COMMAND_FAILED',
        stderr: String(payload.result.stderr || '').trim(),
        stdout: String(payload.result.stdout || '').trim(),
      });
    }
    res.json({ ok: true, isRepo: true, stashes: payload.stashes });
  });

  // POST /api/git/:project/stash-all-pull — compatibility URL for the single Update action
  app.post('/api/git/:project/stash-all-pull', requireLocalhost, rejectBuildOnlyMutation, async (req, res) => {
    // Compatibility URL: the single Update operation owns preservation now.
    res.redirect(307, `/git/${encodeURIComponent(req.params.project)}/pull`);
  });

  // GET /api/git/:project/stash-metadata
  app.get('/api/git/:project/stash-metadata', requireLocalhost, async (req, res) => {
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) {
      return res.status(404).json({
        ok: false,
        error: `Project '${slug}' not found.`,
        code: 'PROJECT_NOT_FOUND',
      });
    }
    if (!isAllowlistedGitProjectPath(cwd)) {
      return res.status(403).json({
        ok: false,
        error: 'Project path is not allowlisted.',
        code: 'PROJECT_PATH_NOT_ALLOWLISTED',
      });
    }

    const revParse = await runGit(['rev-parse', '--git-dir'], cwd, {
      timeoutMs: 5000,
      label: `git-stash-metadata-repo:${slug}`,
    });
    if (revParse.code !== 0) {
      const error = gitErrorText(revParse, 'Unable to load file list: repository is unavailable.');
      const timeout = /timed out|timeout/i.test(error);
      return res.status(timeout ? 504 : 404).json({
        ok: false,
        error,
        code: timeout ? 'GIT_TIMEOUT' : 'GIT_REPOSITORY_UNAVAILABLE',
        stdout: String(revParse.stdout || '').trim(),
        stderr: String(revParse.stderr || '').trim(),
        project: slug,
        projectName: getProjectDisplayName(slug),
      });
    }

    const payload = await getStashMetadata(runGit, cwd);
    if (!payload.ok) {
      const status = payload.code === 'GIT_TIMEOUT'
        ? 504
        : payload.code === 'GIT_LOCKED'
          ? 423
          : (payload.code === 'STASH_NOT_FOUND' || payload.code === 'STASH_MOVED')
            ? 404
            : 500;
      return res.status(status).json({
        ok: false,
        error: payload.error,
        code: payload.code,
        project: slug,
        projectName: getProjectDisplayName(slug),
        stashRef: payload.stashRef,
        stashSha: payload.stashSha,
        stdout: String(payload.result?.stdout || '').trim(),
        stderr: String(payload.result?.stderr || '').trim(),
      });
    }

    res.json({
      ok: true,
      project: slug,
      projectName: getProjectDisplayName(slug),
      stashRef: payload.stashRef,
      stashSha: payload.stashSha,
      statText: payload.statText,
      files: payload.files,
      empty: payload.empty,
    });
  });

  // GET /api/git/:project/stash-evidence — bounded server-side diff for Apollo advice
  app.get('/api/git/:project/stash-evidence', requireLocalhost, async (req, res) => {
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    if (!isAllowlistedGitProjectPath(cwd)) return res.status(403).json({ ok: false, error: 'Project path is not allowlisted.' });

    const metadata = await getStashMetadata(runGit, cwd, { force: true });
    if (!metadata.ok || metadata.empty) {
      return res.status(404).json({ ok: false, error: metadata.error || 'No active stash was found.', code: metadata.code || 'STASH_NOT_FOUND' });
    }
    const evidence = gatherStashEvidencePack(cwd, metadata.stashRef);
    res.json({ ok: true, project: slug, stashSha: metadata.stashSha, stashRef: metadata.stashRef, evidence });
  });

  // POST /api/git/:project/stash-drop
  app.post('/api/git/:project/stash-drop', requireLocalhost, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const stashSha = validateStashSha(req.body?.stashSha);
    const stashMessage = validateStashMessage(req.body?.stashMessage);
    if (!stashSha) return res.status(400).json({ ok: false, error: 'Invalid stashSha.', code: 'INVALID_STASH_SHA' });
    if (stashMessage === null) return res.status(400).json({ ok: false, error: 'Invalid stashMessage.', code: 'INVALID_STASH_MESSAGE' });

    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    if (isStashOperationLocked(cwd)) return res.status(409).json({ ok: false, error: 'Another stash operation is already running.', code: 'STASH_BUSY' });

    return withStashOperationLock(cwd, async () => {
      if (!await ensureGitIndexWritable(cwd, res)) return;

      const payload = await getStashList(runGit, cwd, { force: true });
      if (payload.result.code !== 0) {
        return res.status(500).json({
          ok: false,
          error: gitErrorText(payload.result, 'Failed to list stashes.'),
          code: 'GIT_COMMAND_FAILED',
          stderr: String(payload.result.stderr || '').trim(),
          stdout: String(payload.result.stdout || '').trim(),
        });
      }

      const match = payload.stashes.find(stash => stash.sha === stashSha && (!stashMessage || stash.message === stashMessage));
      if (!match) {
        const reason = _queuePausedReasons?.get?.(slug);
        if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
          await reconcileStaleStashPauseWithLiveGit({
            slug,
            projectRoot: cwd,
            reason,
            runGitList: async () => ({
              status: 0,
              stdout: payload.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
              stderr: '',
            }),
            setPauseState: setQueuePauseState,
            emit: broadcastDeployEvent,
            logFn: log,
          });
        }
        return res.status(404).json({ ok: false, error: 'Stash not found. Refreshing stash state.', code: 'STASH_NOT_FOUND' });
      }

      const dropResult = await runGit(['stash', 'drop', match.ref], cwd);
      stashListCache.delete(cwd);
      stashMetadataCache.delete(cwd);
      if (dropResult.code !== 0) {
        const reason = _queuePausedReasons?.get?.(slug);
        if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
          const afterDrop = await getStashList(runGit, cwd, { force: true });
          if (afterDrop.result.code === 0) {
            await reconcileStaleStashPauseWithLiveGit({
              slug,
              projectRoot: cwd,
              reason,
              runGitList: async () => ({
                status: 0,
                stdout: afterDrop.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
                stderr: '',
              }),
              setPauseState: setQueuePauseState,
              emit: broadcastDeployEvent,
              logFn: log,
            });
          }
        }
        return res.status(500).json({
          ok: false,
          error: gitErrorText(dropResult, 'Failed to drop stash.'),
          code: 'GIT_COMMAND_FAILED',
          command: 'git stash drop',
          exitCode: dropResult.code ?? null,
          stderr: String(dropResult.stderr || '').trim(),
          stdout: String(dropResult.stdout || '').trim(),
        });
      }

      const reason = _queuePausedReasons?.get?.(slug);
      if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
        const afterDrop = await getStashList(runGit, cwd, { force: true });
        if (afterDrop.result.code === 0) {
          await reconcileStaleStashPauseWithLiveGit({
            slug,
            projectRoot: cwd,
            reason,
            runGitList: async () => ({
              status: 0,
              stdout: afterDrop.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
              stderr: '',
            }),
            setPauseState: setQueuePauseState,
            emit: broadcastDeployEvent,
            logFn: log,
          });
        } else {
          log(`[queue] CRITICAL: live stash-list check failed for ${slug} at ${cwd} after stash drop; preserving stale-stash pause.`);
        }
      }

      invalidateCache(slug);
      res.json({ ok: true, dropped: { sha: match.sha, ref: match.ref, message: match.message } });
    });
  });

  // POST /api/git/:project/stash-pop
  app.post('/api/git/:project/stash-pop', requireLocalhost, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const stashSha = validateStashSha(req.body?.stashSha);
    const stashMessage = validateStashMessage(req.body?.stashMessage);
    if (!stashSha) return res.status(400).json({ ok: false, error: 'Invalid stashSha.', code: 'INVALID_STASH_SHA' });
    if (stashMessage === null) return res.status(400).json({ ok: false, error: 'Invalid stashMessage.', code: 'INVALID_STASH_MESSAGE' });

    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    if (isStashOperationLocked(cwd)) return res.status(409).json({ ok: false, error: 'Another stash operation is already running.', code: 'STASH_BUSY' });

    return withStashOperationLock(cwd, async () => {
      if (!await ensureGitIndexWritable(cwd, res)) return;

      const payload = await getStashList(runGit, cwd, { force: true });
      if (payload.result.code !== 0) {
        return res.status(500).json({
          ok: false,
          error: gitErrorText(payload.result, 'Failed to list stashes.'),
          code: 'GIT_COMMAND_FAILED',
          stderr: String(payload.result.stderr || '').trim(),
          stdout: String(payload.result.stdout || '').trim(),
        });
      }

      const match = payload.stashes.find(stash => stash.sha === stashSha && (!stashMessage || stash.message === stashMessage));
      if (!match) {
        const reason = _queuePausedReasons?.get?.(slug);
        if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
          await reconcileStaleStashPauseWithLiveGit({
            slug,
            projectRoot: cwd,
            reason,
            runGitList: async () => ({
              status: 0,
              stdout: payload.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
              stderr: '',
            }),
            setPauseState: setQueuePauseState,
            emit: broadcastDeployEvent,
            logFn: log,
          });
        }
        return res.status(404).json({ ok: false, error: 'Stash not found. Refreshing stash state.', code: 'STASH_NOT_FOUND' });
      }

      const popResult = await restoreStashTransactionally({
        projectPath: cwd,
        stashRef: match.ref,
        runGit: (args, timeoutMs, stdin) => runGit(args, cwd, { timeoutMs, stdin }),
        guardContext: `git-route-${slug}`,
        onStalePark: (parked) => notifyStaleOverlayPark?.(slug, parked),
      });
      stashListCache.delete(cwd);
      stashMetadataCache.delete(cwd);
      if (!popResult.success) {
        const reason = _queuePausedReasons?.get?.(slug);
        if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
          const afterPop = await getStashList(runGit, cwd, { force: true });
          if (afterPop.result.code === 0) {
            await reconcileStaleStashPauseWithLiveGit({
              slug,
              projectRoot: cwd,
              reason,
              runGitList: async () => ({
                status: 0,
                stdout: afterPop.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
                stderr: '',
              }),
              setPauseState: setQueuePauseState,
              emit: broadcastDeployEvent,
              logFn: log,
            });
          }
        }
        const status = popResult.code === 'STASH_CONFLICT' || popResult.code === 'STASH_UNSUPPORTED' || popResult.code === 'STASH_UNTRACKED_UNSAFE'
          ? 409
          : 500;
        return res.status(status).json({
          ok: false,
          ...popResult,
          error: popResult.error || popResult.message || 'Failed to pop stash.',
        });
      }

      const reason = _queuePausedReasons?.get?.(slug);
      if (typeof reconcileStaleStashPauseWithLiveGit === 'function' && reason?.reason === 'stale_stash') {
        const afterPop = await getStashList(runGit, cwd, { force: true });
        if (afterPop.result.code === 0) {
          await reconcileStaleStashPauseWithLiveGit({
            slug,
            projectRoot: cwd,
            reason,
            runGitList: async () => ({
              status: 0,
              stdout: afterPop.stashes.map(stash => `${stash.sha}\x1f${stash.ref}\x1f${stash.message || ''}`).join('\n'),
              stderr: '',
            }),
            setPauseState: setQueuePauseState,
            emit: broadcastDeployEvent,
            logFn: log,
          });
        } else {
          log(`[queue] CRITICAL: live stash-list check failed for ${slug} at ${cwd} after stash pop; preserving stale-stash pause.`);
        }
      }

      invalidateCache(slug);
      res.json({ ok: true, ...popResult, popped: { sha: match.sha, ref: match.ref, message: match.message } });
    });
  });

  // GET /git/:project/log?limit=10&offset=0
  app.get('/git/:project/log', async (req, res) => {
    setNoStore(res);
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const limit  = Math.min(parseInt(req.query.limit)  || 10, 100);
    const offset = Math.max(parseInt(req.query.offset) || 0,  0);

    const revParse = await runGit(['rev-parse', '--git-dir'], cwd);
    if (revParse.code !== 0) return res.json({ isRepo: false, commits: [] });

    const fmt = '%H%x1f%h%x1f%s%x1f%an%x1f%ar';
    const result = await runGit(['log', `--format=${fmt}`, `--skip=${offset}`, `-n`, String(limit)], cwd);
    if (result.code !== 0) return res.json({ isRepo: true, commits: [] });

    const commits = result.stdout.trim().split('\n').filter(Boolean).map(line => {
      const [hash, shortHash, message, author, date] = line.split('\x1f');
      return { hash, shortHash, message, author, date };
    });

    res.json({ isRepo: true, commits });
  });

  // GET /git/:project/branches
  app.get('/git/:project/branches', async (req, res) => {
    setNoStore(res);
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const revParse = await runGit(['rev-parse', '--git-dir'], cwd);
    if (revParse.code !== 0) return res.json({ isRepo: false, branches: [] });

    const result = await runGit(['branch', '-vv'], cwd);
    if (result.code !== 0) return res.json({ isRepo: true, branches: [] });

    const branches = result.stdout.split(/\r?\n/).filter(Boolean).map(line => {
      const prefix  = line.slice(0, 2);
      const current = prefix === '* ';
      const rest    = line.slice(2).trim();
      const name    = rest.split(/\s+/)[0];
      // `git branch -vv` writes an upstream immediately after the short SHA. A
      // bracketed commit subject later in the line is not tracking information.
      const trackM  = rest.match(/^\S+\s+[0-9a-f]+\s+\[([^\]]+)\]/i);
      const tracking = trackM ? trackM[1].split(':')[0] : null;
      return { name, current, tracking };
    });

    res.json({ isRepo: true, branches });
  });

  // GET /git/:project/diff/:hash
  app.get('/git/:project/diff/:hash', async (req, res) => {
    const { project: slug, hash } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    // Only allow safe hex hashes
    if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) {
      return res.status(400).json({ error: 'Invalid commit hash.' });
    }

    const result = await runGit(['show', hash], cwd);
    if (result.code !== 0) {
      log(`[git] diff failed for ${slug}/${hash}: ${(result.stderr || '').trim().slice(0, 500)}`);
      return res.status(404).json({ error: 'Commit not found.' });
    }
    res.json({ diff: result.stdout });
  });

  // POST /git/:project/fetch
  app.post('/git/:project/fetch', async (req, res) => {
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const result = await runGit(['fetch', 'origin'], cwd);
    if (result.code !== 0) {
      log(`[git] fetch failed for ${slug}: ${(result.stderr || '').trim().slice(0, 500)}`);
      return res.status(500).json({ error: 'Fetch failed.' });
    }
    res.json({ ok: true });
  });

  // POST /git/:project/pull
  app.get('/git/:project/pull', (req, res) => {
    setNoStore(res);
    const cwd = _gitProjectPath(req.params.project);
    if (!cwd) return res.status(404).json({ error: 'Project not found.' });
    res.json({ update: publicGitUpdate(gitTabUpdatesForRoute.get(cwd)) });
  });
  app.post('/git/:project/pull', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { branch } = req.body || {};
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!isAllowlistedGitProjectPath(cwd)) return res.status(403).json({ ok: false, error: 'Project path is not allowlisted.', code: 'PROJECT_PATH_NOT_ALLOWED' });

    const existingUpdate = gitTabUpdatesForRoute.get(cwd);
    if (existingUpdate?.state === 'running') return res.status(202).json({ ok: true, update: publicGitUpdate(existingUpdate) });

    if (branch !== undefined && branch !== null && branch !== '') {
      const v = await validateGitBranchName(branch, cwd, slug);
      if (!v.ok) return res.status(400).json({ error: v.error });
    }
    if (!await ensureGitIndexWritableForRoute(cwd, res)) return;
    const update = gitTabUpdatesForRoute.start(cwd, { branch, onSettled: () => {
      invalidateCache(slug);
      broadcastDeployEvent({ type: 'git-status-updated', project: slug });
    } });
    res.status(202).json({ ok: true, update: publicGitUpdate(update) });
  });

  // POST /git/:project/checkout
  app.post('/git/:project/checkout', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { branch } = req.body || {};
    if (!branch) return res.status(400).json({ error: '"branch" is required.' });
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const refusal = canonicalCheckoutBranchMutationRefusal({
      cwd,
      canonicalRoot: protectedCanonicalCheckout?.root,
      canonicalBranch: protectedCanonicalCheckout?.branch,
      requestedBranch: branch,
    });
    if (refusal) return res.status(409).json(refusal);

    const v = await validateGitBranchName(branch, cwd, slug);
    if (!v.ok) return res.status(400).json({ error: v.error });
    if (!await ensureGitIndexWritable(cwd, res)) return;

    const result = await runGit(['checkout', branch], cwd);
    if (result.code !== 0) return res.status(500).json(gitCommandFailure('git checkout', result, 'Checkout failed.'));
    invalidateCache(slug);
    res.json({ ok: true });
  });

  // POST /git/:project/branch — create and checkout new branch
  app.post('/git/:project/branch', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: '"name" is required.' });
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const refusal = canonicalCheckoutBranchMutationRefusal({
      cwd,
      canonicalRoot: protectedCanonicalCheckout?.root,
      canonicalBranch: protectedCanonicalCheckout?.branch,
      requestedBranch: name,
      createsBranch: true,
    });
    if (refusal) return res.status(409).json(refusal);

    const v = await validateGitBranchName(name, cwd, slug);
    if (!v.ok) return res.status(400).json({ error: v.error });
    if (!await ensureGitIndexWritable(cwd, res)) return;

    const result = await runGit(['checkout', '-b', name], cwd);
    if (result.code !== 0) return res.status(500).json(gitCommandFailure('git checkout -b', result, 'Branch creation failed.'));
    invalidateCache(slug);
    res.json({ ok: true });
  });

  // POST /git/:project/stage
  app.post('/git/:project/stage', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { files } = req.body || {};
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!await ensureGitIndexWritable(cwd, res)) return;

    let args;
    if (Array.isArray(files) && files[0] !== 'all') {
      const validated = [];
      try {
        for (const f of files) validated.push(validateGitFilePath(f, cwd));
      } catch (err) {
        return res.status(400).json({ error: err.message || 'Invalid file path' });
      }
      args = ['add', '--', ...validated];
    } else {
      args = ['add', '-A'];
    }
    const result = await runGit(args, cwd);
    if (result.code !== 0) {
      const payload = gitCommandFailure('git add', result, 'Stage failed.');
      log(`[git] stage failed for ${slug}: ${(payload.stderr || payload.stdout || '').slice(0, 500)}`);
      return res.status(500).json(payload);
    }
    invalidateCache(slug);
    res.json({ ok: true });
  });

  // POST /git/:project/ignore
  app.post('/git/:project/ignore', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { patterns } = req.body || {};
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!Array.isArray(patterns) || patterns.length === 0) {
      return res.status(400).json({ error: 'patterns must be a non-empty array' });
    }
    if (patterns.length > 50) {
      return res.status(400).json({ error: 'Too many patterns (max 50)' });
    }
    const normalized = [];
    try {
      for (const p of patterns) {
        if (typeof p !== 'string') throw new Error('Each pattern must be a string');
        if (p.length > 255) throw new Error('Pattern exceeds max length of 255 characters');
        const isFolder = p.endsWith('/');
        const pathPart = isFolder ? p.slice(0, -1) : p;
        validateGitFilePath(pathPart, cwd);
        const fwd = pathPart.replace(/\\/g, '/');
        normalized.push(isFolder ? `${fwd}/` : fwd);
      }
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Invalid pattern' });
    }
    const gitignorePath = join(cwd, '.gitignore');
    let existing = '';
    if (existsSync(gitignorePath)) {
      existing = readFileSync(gitignorePath, 'utf8');
    }
    const existingSet = new Set(existing.split('\n').map(l => l.trim()).filter(Boolean));
    const added = [];
    const skipped = [];
    const toAdd = [];
    for (const pat of normalized) {
      if (existingSet.has(pat)) {
        skipped.push(pat);
      } else {
        added.push(pat);
        toAdd.push(pat);
      }
    }
    if (toAdd.length > 0) {
      let content = existing;
      if (content.length > 0 && !content.endsWith('\n')) content += '\n';
      content += toAdd.join('\n') + '\n';
      writeFileSync(gitignorePath, content, 'utf8');
    }
    invalidateCache(slug);
    res.json({ ok: true, added, skipped });
  });

  // POST /git/:project/unstage
  app.post('/git/:project/unstage', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { files } = req.body || {};
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!await ensureGitIndexWritable(cwd, res)) return;

    let args;
    if (Array.isArray(files) && files[0] !== 'all') {
      const validated = [];
      try {
        for (const f of files) validated.push(validateGitFilePath(f, cwd));
      } catch (err) {
        return res.status(400).json({ error: err.message || 'Invalid file path' });
      }
      args = ['reset', 'HEAD', '--', ...validated];
    } else {
      args = ['reset', 'HEAD'];
    }
    const result = await runGit(args, cwd);
    if (result.code !== 0) {
      const payload = gitCommandFailure('git reset', result, 'Unstage failed.');
      log(`[git] unstage failed for ${slug}: ${(payload.stderr || payload.stdout || '').slice(0, 500)}`);
      return res.status(500).json(payload);
    }
    invalidateCache(slug);
    res.json({ ok: true });
  });

  // POST /git/:project/commit
  app.post('/git/:project/commit', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { message } = req.body || {};
    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Commit message is required.' });
    }
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!await ensureGitIndexWritable(cwd, res)) return;

    const stagedCheck = await runGit(['diff', '--cached', '--name-only'], cwd);
    if (stagedCheck.code === 0 && !stagedCheck.stdout.trim()) {
      return res.status(400).json({
        error: 'No files are staged. Stage files first, then commit.',
        message: 'No files are staged. Stage files first, then commit.',
        code: 'NO_STAGED_FILES',
      });
    }

    const result = await runGit(['commit', '-m', message.trim()], cwd);
    if (result.code !== 0) {
      const payload = gitCommandFailure('git commit', result, 'Commit failed.');
      log(`[git] commit failed for ${slug}: ${(payload.stderr || payload.stdout || '').slice(0, 500)}`);
      return res.status(500).json(payload);
    }

    // This route used to stop at the commit and return a bare { ok: true }, while its
    // sibling add-and-commit pushed and reported push state. One mental model — "commit
    // in Orbit" — with two opposite outcomes, and the non-pushing one gave no indication
    // the work was still local. On a multi-node setup that reads as shipped until another
    // node diverges: it stranded a handoff doc for a full day and twice let BLC reach
    // ahead-12 while holding the only copy of work. Mirror add-and-commit exactly, down to
    // the 207 partial-success shape, so the two routes can no longer disagree.
    const pushResult = await safeFinalizeGitPush(slug, cwd, 'manual-api');
    invalidateCache(slug);
    if (!pushResult.ok && !pushResult.skipped) {
      const pushError = pushResult.statusMessage || 'Push failed.';
      log(`[git] commit push failed: ${slug} — ${pushError}`);
      // The commit DID land — surface that alongside the push failure rather than
      // reporting a flat error, so the caller knows the work is safe locally.
      if (pushResult.code === 'COORDINATOR_SUBTASK_PUSH_REFUSED') {
        return res.status(409).json({ ok: false, output: result.stdout.trim(), error: pushResult.statusMessage, code: pushResult.code });
      }
      return res.status(207).json({ ok: false, output: result.stdout.trim(), pushError });
    }
    log(`[git] commit ${pushResult.skipped ? 'push skipped' : 'pushed'}: ${slug} — ${pushResult.statusMessage}`);
    res.json({
      ok: true,
      output: result.stdout.trim(),
      pushed: !pushResult.skipped,
      pushStatus: pushResult.statusMessage,
    });
  });

  // POST /git/:project/publish-policy — set the git publish mode for this project.
  //
  // The mode governs whether Orbit auto-pushes after a run. It has always existed but had
  // no UI and no default anyone chose: normalizeGitPublishPolicy falls back to COMMIT_ONLY
  // when a project carries no gitPublish block, so every project silently never pushed.
  // That is invisible until two nodes diverge, and it stranded work for weeks.
  app.post('/git/:project/publish-policy', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, express.json(), async (req, res) => {
    const { project: slug } = req.params;
    if (!config?.projects?.[slug]) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    const mode = String(req.body?.mode || '').trim();
    if (!Object.values(GIT_PUBLISH_MODES).includes(mode)) {
      return res.status(400).json({
        ok: false,
        error: `mode must be one of: ${Object.values(GIT_PUBLISH_MODES).join(', ')}`,
      });
    }
    try {
      const currentPolicy = config.projects[slug].gitPublish && typeof config.projects[slug].gitPublish === 'object'
        ? config.projects[slug].gitPublish
        : {};
      const requestedRemote = typeof req.body?.remote === 'string' ? req.body.remote.trim() : '';
      const requestedBranch = typeof req.body?.branch === 'string'
        ? req.body.branch.trim().replace(/^refs\/heads\//, '')
        : '';
      const shouldResolve = mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM
        && (!requestedRemote || !requestedBranch)
        && (!currentPolicy.remote || !currentPolicy.branch);
      const metadata = shouldResolve
        ? await resolveProjectGitPublishMetadataForRoute(config.projects[slug].path, {
            existing: {
              remote: requestedRemote || currentPolicy.remote,
              branch: requestedBranch || currentPolicy.branch,
            },
          })
        : null;
      const remote = requestedRemote || currentPolicy.remote || metadata?.remote || null;
      const branch = requestedBranch || currentPolicy.branch || metadata?.branch || null;
      // Merge rather than replace: remote/branch/timeout overrides live in the same block
      // and must survive a mode change made from the UI.
      patchProjectForRoute(slug, (current) => ({
        gitPublish: {
          ...(current?.gitPublish && typeof current.gitPublish === 'object' ? current.gitPublish : {}),
          mode,
          ...(remote ? { remote } : {}),
          ...(branch ? { branch } : {}),
        },
      }));
      if (config.projects[slug]) {
        config.projects[slug].gitPublish = {
          ...(config.projects[slug].gitPublish || {}),
          mode,
          ...(remote ? { remote } : {}),
          ...(branch ? { branch } : {}),
        };
      }
    } catch (err) {
      log(`[git] publish-policy write failed for ${slug}: ${err?.message || err}`);
      return res.status(500).json({ ok: false, error: 'Could not save the publish policy.' });
    }
    invalidateCache(slug);
    try { broadcastDeployEvent({ type: 'git-status-updated', project: slug }); } catch { /* never block */ }
    log(`[git] publish-policy ${slug} -> ${mode}`);
    // Echo the NORMALIZED policy so the caller renders what will actually happen.
    res.json({ ok: true, policy: normalizeGitPublishPolicy(config.projects[slug]), node: getLocalNodeName() });
  });

  // GET /api/git/publish-matrix — publish policy for every project on every known node.
  //
  // gitPublish lives in per-node config.json and travels by no other route, so a node
  // cannot otherwise see that its peers will never auto-push. Each node announces its
  // effective policy in the relay roster; this reads that roster and pivots it.
  //
  // A node running a build that predates the announcement reports `unknown` rather than a
  // guess. That is deliberate: rendering it as commit-only would be a fabrication, and
  // rendering it as push-upstream would hide exactly the drift this endpoint exists to show.
  app.get('/api/git/publish-matrix', requireLocalhost, (_req, res) => {
    const localName = getLocalNodeName();
    const relay = (() => { try { return getRelayStatus() || {}; } catch { return {}; } })();
    const remoteNodes = Array.isArray(relay.nodes) ? relay.nodes : [];

    const nodes = [];
    const byProject = new Map();
    const record = (nodeKey, slug, mode) => {
      if (!byProject.has(slug)) byProject.set(slug, {});
      byProject.get(slug)[nodeKey] = mode;
    };

    // This node reads from config directly — always authoritative, never `unknown`.
    nodes.push({ node: localName || 'this node', local: true, reachable: true });
    for (const [slug, project] of Object.entries(config?.projects || {})) {
      record(localName || 'this node', slug, normalizeGitPublishPolicy(project).mode);
    }

    for (const node of remoteNodes) {
      const name = String(node?.nodeName || node?.name || node?.nodeId || '').trim();
      if (!name || name === localName) continue;
      nodes.push({ node: name, local: false, reachable: node?.online !== false });
      for (const pr of (node?.projects || [])) {
        if (!pr?.slug) continue;
        record(name, pr.slug, pr?.gitPublish?.mode || 'unknown');
      }
    }

    const nodeKeys = nodes.map(n => n.node);
    const projects = [...byProject.entries()]
      .map(([slug, modes]) => {
        const present = nodeKeys.map(k => modes[k]).filter(m => m && m !== 'unknown');
        return {
          slug,
          displayName: getProjectDisplayName(slug),
          modes: Object.fromEntries(nodeKeys.map(k => [k, modes[k] || 'absent'])),
          // Only a disagreement between two KNOWN policies counts. A node that has not
          // announced yet is not evidence of drift.
          divergent: new Set(present).size > 1,
        };
      })
      .sort((a, b) => (Number(b.divergent) - Number(a.divergent)) || a.slug.localeCompare(b.slug));

    res.json({
      ok: true,
      localNode: localName,
      nodes,
      projects,
      divergentCount: projects.filter(p => p.divergent).length,
      modes: Object.values(GIT_PUBLISH_MODES),
    });
  });

  // GET /api/git/:project/index-lock
  app.get('/api/git/:project/index-lock', (req, res) => {
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    res.json({ ok: true, locked: existsSync(join(cwd, '.git', 'index.lock')) });
  });

  // POST /git/:project/push
  app.post('/git/:project/push', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const result = await safeFinalizeGitPush(slug, cwd, 'manual-api');
    if (result.code === 'COORDINATOR_SUBTASK_PUSH_REFUSED') {
      return res.status(409).json({ ok: false, error: result.statusMessage, code: result.code });
    }
    if (!result.ok && !result.skipped) return res.status(500).json({ error: result.statusMessage || 'Push failed.' });
    res.json({
      ok: result.ok,
      skipped: result.skipped,
      output: result.statusMessage,
      branch: result.branch,
      upstream: result.upstream,
      pushMode: result.pushMode,
    });
  });

  // Project settings persistence uses the existing config.json project entry.
  app.get('/api/git/:project/untracked-dismiss', requireLocalhost, (req, res) => {
    const project = loadProjectEntryForRoute(req.params.project);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    res.json({ ...(project.settings?.untrackedDismissals || { paths: [], signatures: [] }), neverCommit: ['.orbit/', '.orbit-artifacts/'] });
  });
  app.post('/api/git/:project/untracked-dismiss', requireLocalhost, async (req, res) => {
    const slug = req.params.project;
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: 'Project not found.' });
    try {
      const { signature, scope = 'set', removePath, removeSignature } = req.body || {};
      if (!['set', 'paths'].includes(scope)) return res.status(400).json({ error: 'Invalid dismissal scope.' });
      let warning;
      if (!removePath && !removeSignature) {
        warning = await readUntrackedWarning(cwd, loadProjectEntryForRoute(slug)?.settings || {}, runGit);
        if (signature !== warning.signature || warning.clear) return res.status(409).json({ error: 'Directory set changed. Refresh the warning before dismissing.' });
      }
      const project = patchProjectForRoute(slug, current => {
        const policy = current.settings?.untrackedDismissals || {};
        let paths = policy.paths || [];
        let signatures = policy.signatures || [];
        if (removePath) paths = paths.filter(p => p !== normalizeWarningPath(removePath));
        else if (removeSignature) signatures = signatures.filter(s => s !== removeSignature);
        else if (scope === 'paths') paths = [...new Set([...paths, ...warning.directories.map(normalizeWarningPath)])];
        else signatures = [...new Set([...signatures, signature])];
        return { settings: { ...current.settings, untrackedDismissals: { paths, signatures } } };
      });
      const next = await readUntrackedWarning(cwd, project?.settings || {}, runGit);
      broadcastDeployEvent({ type: 'untracked-directories', project: slug, projectWide: true, ...next });
      res.json({ ok: true, warning: next });
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  // POST /git/:project/add-and-commit — commit specific untracked directories then push.
  // If directories is empty, skip add/commit and only push (branch already ahead of origin).
  app.post('/git/:project/add-and-commit', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation, async (req, res) => {
    const { project: slug } = req.params;
    const { directories, promptNumber, confirmToken } = req.body || {};
    const cwd = _gitProjectPath(slug);
    if (!cwd) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!Array.isArray(directories)) {
      return res.status(400).json({ error: '"directories" must be an array.' });
    }

    let commit = null;

    if (directories.length > 0) {
      if (!await ensureGitIndexWritableForRoute(cwd, res)) return;
      // Sprint 3.2: replaced bespoke validation with shared validateGitFilePath
      // which is realpath-aware (handles symlinks) and rejects .git internals.
      const validated = [];
      try {
        for (const dir of directories) validated.push(validateGitFilePath(normalizeWarningPath(dir), cwd));
      } catch (err) {
        return res.status(400).json({ error: err.message || 'Invalid directory path' });
      }
      const internalPaths = validated.filter(isOrbitInternalPath);
      if (internalPaths.length > 0) {
        return res.status(400).json({ error: `Refusing to stage Orbit-internal path(s): ${internalPaths.join(', ')}. Remove them from Commit & Push.` });
      }
      const protectedPaths = rejectCredentialBearingStagePaths(validated);
      if (protectedPaths.length > 0) {
        return res.status(400).json({
          error: `Refusing to stage credential-bearing path(s): ${protectedPaths.join(', ')}. Remove them from Commit & Push and rotate any exposed credential.`,
        });
      }
      try {
        const annotations = await annotateDirectories(cwd, validated, runGit);
        const refusal = untrackedCommitRefusal(slug, annotations, loadProjectEntryForRoute(slug)?.settings || {}, confirmToken);
        if (refusal) return res.status(refusal.status).json(refusal);
      } catch (error) { return res.status(400).json({ error: error.message }); }
      // Compound op: prior shell-chain semantics were `git add && git commit`
      // (abort on add failure). Preserved by checking code !== 0 between calls.
      const addResult = await runGit(['add', '--', ...validated], cwd);
      if (addResult.code !== 0) {
        const payload = gitCommandFailure('git add', addResult, 'git add failed.');
        log(`[git] add-and-commit add failed for ${slug}: ${(payload.stderr || payload.stdout || '').slice(0, 500)}`);
        return res.status(500).json(payload);
      }
      const msg = `chore: commit untracked directories after prompt #${promptNumber || '?'} [vercel skip]`;
      const commitResult = await runGit(['commit', '-m', msg], cwd);
      if (commitResult.code !== 0) {
        const payload = gitCommandFailure('git commit', commitResult, 'Commit failed.');
        log(`[git] add-and-commit commit failed for ${slug}: ${(payload.stderr || payload.stdout || '').slice(0, 500)}`);
        return res.status(500).json(payload);
      }
      const hashMatch = commitResult.stdout.match(/\[[\w/]+ ([0-9a-f]+)\]/);
      commit = hashMatch ? hashMatch[1] : 'unknown';
      log(`[git] add-and-commit: ${slug} — dirs: ${validated.join(', ')} — commit: ${commit}`);
    }

    const pushResult = await safeFinalizeGitPush(slug, cwd, 'add-and-commit');
    if (pushResult.code === 'COORDINATOR_SUBTASK_PUSH_REFUSED') {
      return res.status(409).json({ ok: false, commit, error: pushResult.statusMessage, code: pushResult.code });
    }
    if (!pushResult.ok && !pushResult.skipped) {
      const pushError = pushResult.statusMessage || 'Push failed.';
      log(`[git] add-and-commit push failed: ${slug} — ${pushError}`);
      // Return partial success: commit happened (if any) but push failed
      return res.status(207).json({ ok: false, commit, pushError });
    }
    log(`[git] add-and-commit ${pushResult.skipped ? 'push skipped' : 'pushed'}: ${slug} — ${pushResult.statusMessage}`);
    invalidateCache(slug);
    let warning;
    try {
      warning = await readUntrackedWarning(cwd, loadProjectEntryForRoute(slug)?.settings || {}, runGit);
      broadcastDeployEvent({ type: 'untracked-directories', project: slug, projectWide: true, ...warning });
    } catch (error) { log(`[git] Unable to refresh untracked warning: ${error.message}`); }
    res.json({ ok: true, commit, pushed: !pushResult.skipped, pushStatus: pushResult.statusMessage, warning });
  });
}
