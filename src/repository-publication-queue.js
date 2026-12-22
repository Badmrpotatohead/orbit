/**
 * Repository publication turn lock and upstream-publication OBSERVATION.
 *
 * #7240 deleted the durable publication queue that used to live here: the
 * per-commit JSON entries under `<git-common-dir>/orbit-publication/`, the
 * drain, its retry timers, the dead-letter/policy-denied settlement states and
 * every sweep that walked those files. Under the office model the agent
 * pushes its own work and Orbit OBSERVES publication; where a project's
 * git-publish policy genuinely requires Orbit to push, the settlement path
 * makes ONE direct attempt and records the result. What remains here is the
 * repository turn lock (so two publishers cannot push at once) and
 * `reconcileDurablePublicationRecord`, a read-only question about whether a
 * commit — or its patch — is already contained by the upstream ref.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { normalizeGitPublishPolicy, upstreamPushRequired } from './git-publish-state.js';

export const DEFAULT_PUBLICATION_TURN_TIMEOUT_MS = 120_000;
export const DEFAULT_PUBLICATION_TURN_POLL_MS = 50;
export const DEFAULT_PUBLICATION_LOCK_STALE_MS = 10 * 60_000;
export const DEFAULT_PUBLICATION_UPSTREAM_REF = 'origin/master';
export const POLICY_FORBIDS_PUSH_RULE = 'policy-forbids-push';
const POLICY_DENIAL_RE = /git-publish policy mode ["']?[^"'\s]+["']? does not allow automatic push/i;

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

// Statuses that still describe work Orbit intends to finish. Deliberately the
// same set src/prompt-number-push-gate.js treats as live, so "is this row still
// live" has one answer across the codebase.
export const LIVE_PROMPT_STATUSES = Object.freeze([
  'pending', 'pending_approval', 'pending_review', 'waiting', 'launching',
  'running', 'queued', 'approved', 'integrating', 'retrying',
]);

export function isLivePromptStatus(status) {
  return LIVE_PROMPT_STATUSES.includes(String(status || '').trim().toLowerCase());
}

export function publicationPolicyDenialReason(mode) {
  return `git-publish policy mode "${String(mode || 'commit-only')}" does not allow automatic push`;
}

export function isPermanentPolicyDenial(value) {
  if (value == null) return false;
  if (typeof value === 'string') return POLICY_DENIAL_RE.test(value);
  const item = value.item && typeof value.item === 'object' ? value.item : value;
  const texts = [
    item?.lastError,
    item?.reason,
    item?.push?.reason,
    value?.lastError,
    value?.reason,
    value?.push?.reason,
    value?.reconciliation?.reason,
  ];
  return texts.some(text => POLICY_DENIAL_RE.test(String(text || '')));
}

function delay(ms) {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

function gitCommonDirectory(repositoryRoot) {
  const root = resolve(repositoryRoot);
  const dotGit = join(root, '.git');
  if (!existsSync(dotGit)) return join(root, '.orbit', 'git-state');
  try {
    const marker = readFileSync(dotGit, 'utf8').trim();
    const match = marker.match(/^gitdir:\s*(.+)$/i);
    if (!match) return dotGit;
    const gitDir = resolve(root, match[1]);
    try {
      const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      return isAbsolute(common) ? resolve(common) : resolve(gitDir, common);
    } catch {
      return gitDir;
    }
  } catch {
    return dotGit;
  }
}

export function publicationStateDirectory(repositoryRoot) {
  return join(gitCommonDirectory(repositoryRoot), 'orbit-publication');
}

export function publicationTurnLockPath(repositoryRoot) {
  return join(publicationStateDirectory(repositoryRoot), 'publication.lock');
}

function processIsAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLockOwner(lockPath) {
  try { return JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; }
}

function lockCanBeRecovered(lockPath, staleMs) {
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs <= staleMs) return false;
    const owner = readLockOwner(lockPath);
    return !owner || !processIsAlive(owner.pid);
  } catch {
    return false;
  }
}

export async function acquireRepositoryPublicationTurn({
  repositoryRoot,
  queueRowId = null,
  timeoutMs = DEFAULT_PUBLICATION_TURN_TIMEOUT_MS,
  pollMs = DEFAULT_PUBLICATION_TURN_POLL_MS,
  staleMs = DEFAULT_PUBLICATION_LOCK_STALE_MS,
} = {}) {
  if (!repositoryRoot) throw new TypeError('repositoryRoot is required');
  const lockPath = publicationTurnLockPath(repositoryRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const started = Date.now();
  while (Date.now() - started < Math.max(1, Number(timeoutMs))) {
    let fd = null;
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${JSON.stringify({
        token,
        pid: process.pid,
        queueRowId: Number(queueRowId) || null,
        acquiredAt: new Date().toISOString(),
      })}\n`, 'utf8');
      let released = false;
      return {
        acquired: true,
        lockPath,
        waitedMs: Date.now() - started,
        release() {
          if (released) return;
          released = true;
          try { closeSync(fd); } catch { /* best effort */ }
          try {
            if (readLockOwner(lockPath)?.token === token) unlinkSync(lockPath);
          } catch { /* best effort */ }
        },
      };
    } catch (error) {
      if (fd != null) try { closeSync(fd); } catch { /* best effort */ }
      if (error?.code !== 'EEXIST') throw error;
      if (lockCanBeRecovered(lockPath, Math.max(1, Number(staleMs)))) {
        try { unlinkSync(lockPath); } catch { /* another waiter recovered it */ }
        continue;
      }
      await delay(Math.max(1, Number(pollMs)));
    }
  }
  const owner = readLockOwner(lockPath);
  return {
    acquired: false,
    lockPath,
    waitedMs: Date.now() - started,
    reason: 'publication-turn-timeout',
    ownerQueueRowId: Number(owner?.queueRowId) || null,
  };
}

export async function runSerializedPublication({ repositoryRoot, queueRowId = null, publish, ...lockOptions } = {}) {
  if (typeof publish !== 'function') throw new TypeError('publish is required');
  const turn = await acquireRepositoryPublicationTurn({ repositoryRoot, queueRowId, ...lockOptions });
  if (!turn.acquired) return { ok: false, retryable: true, ...turn };
  try {
    const result = await publish();
    return { ok: true, waitedMs: turn.waitedMs, result };
  } finally {
    turn.release();
  }
}

function gitResult(result) {
  const ok = result?.ok === true || result?.status === 0;
  return {
    ok,
    status: Number.isInteger(result?.status) ? result.status : (ok ? 0 : -1),
    stdout: String(result?.stdout || '').trim(),
    stderr: String(result?.stderr || result?.error?.message || ''),
  };
}

async function containedByUpstream(runGit, commit, upstreamRef, timeoutMs) {
  if (!COMMIT_RE.test(String(commit || '').trim())) return false;
  const result = gitResult(await runGit(['merge-base', '--is-ancestor', String(commit).trim(), upstreamRef], {
    timeout: timeoutMs, timeoutMs,
  }));
  return result.ok;
}

/**
 * Decide whether a queue entry still describes work that is missing upstream.
 *
 * This is the stored-vs-derived correction the reshaping plan recorded on
 * 2026-08-15: a stored `integrated-awaiting-push` marker and a nonzero attempt
 * counter are bookkeeping, NOT evidence that anything is unpublished. The
 * repository is the authority, and a terminal non-shipped row has no work to
 * publish at all.
 *
 * runGit(args, options) -> { ok|status, stdout, stderr }
 */
export async function reconcileDurablePublicationRecord({
  item,
  runGit,
  upstreamRef = DEFAULT_PUBLICATION_UPSTREAM_REF,
  promptRow = null,
  timeoutMs = 30_000,
  projectConfig = null,
} = {}) {
  const commit = String(item?.commit || '').trim().toLowerCase();
  const explicitPolicy = projectConfig || (item?.policy?.mode ? { gitPublish: item.policy } : null);
  if (isPermanentPolicyDenial(item) || isPermanentPolicyDenial(item?.lastError)
      || (explicitPolicy && !upstreamPushRequired(explicitPolicy))) {
    const policy = normalizeGitPublishPolicy(explicitPolicy || {});
    return {
      discard: true,
      terminal: true,
      rule: POLICY_FORBIDS_PUSH_RULE,
      reason: item?.lastError && isPermanentPolicyDenial(item.lastError)
        ? String(item.lastError)
        : publicationPolicyDenialReason(policy.mode),
    };
  }
  if (typeof runGit === 'function') {
    if (await containedByUpstream(runGit, commit, upstreamRef, timeoutMs)) {
      return {
        discard: true,
        rule: 'entry-commit-on-upstream',
        reason: `commit ${commit} is contained in ${upstreamRef}`,
        confirmation: {
          confirmed: true,
          source: 'upstream-ancestry',
          commit,
          upstreamRef,
          equivalent: false,
        },
      };
    }
    const integrated = String(promptRow?.integrated_commit_hash || '').trim().toLowerCase();
    if (integrated && integrated !== commit
        && await containedByUpstream(runGit, integrated, upstreamRef, timeoutMs)) {
      return {
        discard: true,
        rule: 'row-integrated-commit-on-upstream',
        reason: `row integrated commit ${integrated} is contained in ${upstreamRef}`,
        confirmation: {
          confirmed: true,
          source: 'upstream-ancestry',
          commit: integrated,
          upstreamRef,
          equivalent: false,
        },
      };
    }
    if (COMMIT_RE.test(commit)) {
      // git cherry compares patch-ids: a rebase or a re-commit under a different
      // subject still proves the content landed.
      const cherry = gitResult(await runGit(['cherry', upstreamRef, commit], { timeout: timeoutMs, timeoutMs }));
      const line = cherry.stdout.split(/\r?\n/).map(value => value.trim())
        .find(value => /^[-+] [0-9a-f]{7,64}(?:$| )/.test(value));
      if (cherry.ok && line && line.startsWith('- ')) {
        return {
          discard: true,
          rule: 'patch-identity-on-upstream',
          reason: `an equivalent patch for ${commit} is already applied on ${upstreamRef}`,
          confirmation: {
            confirmed: true,
            source: 'upstream-patch-equivalence',
            commit,
            upstreamRef,
            equivalent: true,
          },
        };
      }
    }
  }
  if (promptRow && !isLivePromptStatus(promptRow.status)) {
    const shipped = String(promptRow.verdict || '').trim().toLowerCase() === 'shipped';
    if (!shipped) {
      return {
        discard: true,
        rule: 'terminal-non-shipped-row',
        reason: `q${promptRow.id} is terminal and non-shipped (status=${promptRow.status} verdict=${promptRow.verdict || 'none'}); its branch is preserved and there is nothing to publish`,
      };
    }
  }
  return {
    discard: false,
    rule: null,
    reason: promptRow
      ? `commit ${commit} is absent from ${upstreamRef} and q${promptRow.id} is still live (status=${promptRow.status})`
      : `commit ${commit} is absent from ${upstreamRef} and no prompt row was resolved`,
  };
}

