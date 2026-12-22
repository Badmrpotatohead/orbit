// src/runner-commit.js
//
// Implements the runner-side commit path defined in
// context/agent-commit-protocol.md (#NEXT-a).
//
// All exports here are pure / dependency-injected so the unit tests in
// tests/runner-commit.test.js can exercise every branch without touching
// real git or the real filesystem.
//
// IMPORTANT: this module is dormant by default. When ORBIT_COMMIT_MODE is
// unset, "legacy", or "manual", server.js never enters the runner-commit
// branch — so importing this file has no behavioral effect on the existing
// agent-commits-itself flow. The flag is what activates it.

import { execFileSync } from './instrumented-child-process.js';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, sep, posix } from 'node:path';
import { publishAndInspectCommit } from './git-publish-state.js';
import { readCompletionLog } from './completion-log.js';

// ── Mode handling ────────────────────────────────────────────────────────

/**
 * Read and normalize ORBIT_COMMIT_MODE. Anything we don't recognize falls
 * back to 'unset' so unknown values can't accidentally activate the new
 * code path.
 *
 * @param {NodeJS.ProcessEnv} [env] override for tests
 * @returns {'runner'|'manual'|'legacy'|'unset'}
 */
export function getCommitMode(env = process.env) {
  const raw = (env.ORBIT_COMMIT_MODE || '').trim().toLowerCase();
  if (raw === 'runner') return 'runner';
  if (raw === 'manual') return 'manual';
  if (raw === 'legacy') return 'legacy';
  return 'unset';
}

/**
 * True when the runner is the trusted committer. Every other mode means
 * "do not run the new code path."
 */
export function isRunnerMode(env = process.env) {
  return getCommitMode(env) === 'runner';
}

// ── Manifest path helpers ────────────────────────────────────────────────

export const MANIFEST_DIR = '.orbit';
export const MANIFEST_FILENAME = 'last-commit-manifest.json';
export const STALE_MANIFEST_FILENAME = 'last-commit-manifest.stale.json';

export function manifestPathFor(worktreePath) {
  return join(worktreePath, MANIFEST_DIR, MANIFEST_FILENAME);
}

export function staleManifestPathFor(worktreePath) {
  return join(worktreePath, MANIFEST_DIR, STALE_MANIFEST_FILENAME);
}

// ── Manifest schema ──────────────────────────────────────────────────────

const VALID_EXIT_STATUSES = new Set(['applied', 'applied-with-warnings', 'failed']);

/**
 * Validate a parsed manifest object against the schema in
 * context/agent-commit-protocol.md §3. Returns { ok, errors }.
 */
export function validateManifestSchema(obj) {
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, errors: ['manifest must be a JSON object'] };
  }
  if (typeof obj.promptNumber !== 'string' || !obj.promptNumber) {
    errors.push('promptNumber must be a non-empty string');
  }
  if (typeof obj.commitMessage !== 'string' || !obj.commitMessage) {
    errors.push('commitMessage must be a non-empty string');
  }
  if (!Array.isArray(obj.filesChanged)) {
    errors.push('filesChanged must be an array');
  } else if (obj.filesChanged.some((p) => typeof p !== 'string' || !p)) {
    errors.push('filesChanged entries must be non-empty strings');
  }
  if (!Array.isArray(obj.excludePatterns)) {
    errors.push('excludePatterns must be an array');
  } else if (obj.excludePatterns.some((p) => typeof p !== 'string')) {
    errors.push('excludePatterns entries must be strings');
  }
  if (!Array.isArray(obj.verification)) {
    errors.push('verification must be an array');
  }
  if (!VALID_EXIT_STATUSES.has(obj.agentExitStatus)) {
    errors.push(`agentExitStatus must be one of ${[...VALID_EXIT_STATUSES].join(', ')}`);
  }
  if (typeof obj.timestamp !== 'string' || !obj.timestamp) {
    errors.push('timestamp must be a non-empty string');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Read and parse the manifest. Returns one of:
 *   { ok: true, manifest }
 *   { ok: false, status: 'commit-blocked, no manifest' }
 *   { ok: false, status: 'commit-blocked, manifest invalid', reason: string }
 *
 * Pure: takes a deps bag so tests can stub readFileSync/existsSync.
 */
export function readManifest(manifestPath, deps = {}) {
  const fsExists = deps.existsSync || existsSync;
  const fsRead = deps.readFileSync || readFileSync;
  if (!fsExists(manifestPath)) {
    return { ok: false, status: 'commit-blocked, no manifest' };
  }
  let raw;
  try {
    raw = fsRead(manifestPath, 'utf8');
  } catch (err) {
    return { ok: false, status: 'commit-blocked, manifest invalid', reason: `read failed: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, status: 'commit-blocked, manifest invalid', reason: `JSON parse: ${err.message}` };
  }
  const v = validateManifestSchema(parsed);
  if (!v.ok) {
    return { ok: false, status: 'commit-blocked, manifest invalid', reason: v.errors.join('; ') };
  }
  return { ok: true, manifest: parsed };
}

// ── git status parsing ───────────────────────────────────────────────────

/**
 * Parse the output of `git status --porcelain` into a set of repo-relative
 * paths that are dirty (modified, added, untracked, renamed, etc.).
 *
 * Renames produce two paths separated by " -> "; we take the destination
 * since that's what would be staged.
 */
export function parseGitStatusPorcelain(stdout) {
  const out = new Set();
  if (!stdout) return out;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    // Porcelain v1: XY<space>path  or  XY<space>old -> new
    const trimmed = line.length > 3 ? line.slice(3) : '';
    if (!trimmed) continue;
    let path = trimmed;
    const arrow = trimmed.indexOf(' -> ');
    if (arrow !== -1) path = trimmed.slice(arrow + 4);
    // Strip surrounding quotes that git uses for paths containing special chars
    if (path.startsWith('"') && path.endsWith('"')) {
      path = path.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    }
    out.add(path);
  }
  return out;
}

/**
 * Parse `git status --porcelain=v1 -z` into `{ x, y, path, origPath }` entries.
 *
 * Every record is `XY<space>path` followed by NUL. A rename or copy carries one
 * more NUL-terminated field holding the source path (`R  new\0old\0`). Paths
 * are raw — no quoting, no ` -> ` — and nothing here may be trimmed: the
 * leading space of ` M path` IS the X column, so trimming the output before
 * slicing the fixed three-character prefix silently eats the first character
 * of the first tracked path. A record without a space at index 2 means the
 * caller handed us altered output, and a guessed path is worse than none, so
 * this throws instead of returning one.
 */
export function parseGitStatusPorcelainZ(stdout) {
  const entries = [];
  if (!stdout) return entries;
  const fields = String(stdout).split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    if (field.length < 4 || field[2] !== ' ') {
      throw new Error(`malformed git status -z record: ${JSON.stringify(field.slice(0, 120))}`);
    }
    const x = field[0];
    const y = field[1];
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = fields[index + 1];
      if (!origPath) throw new Error(`git status -z rename record has no source path: ${JSON.stringify(field.slice(0, 120))}`);
      index += 1;
    }
    entries.push({ x, y, path: field.slice(3), origPath });
  }
  return entries;
}

/** One parsed -z entry as a readable porcelain v1 line (`R  old -> new`, unquoted). */
export function formatGitStatusEntry(entry) {
  return `${entry.x}${entry.y} ${entry.origPath == null ? '' : `${entry.origPath} -> `}${entry.path}`;
}

// ── Exclude pattern matching ─────────────────────────────────────────────

/**
 * Tiny glob-ish matcher tuned for the kind of patterns the protocol uses:
 *   - trailing "/" matches a directory prefix (".orbit-sandbox/")
 *   - leading "*" matches a suffix ("*.swp")
 *   - bare filename matches anywhere in the path ("Thumbs.db", ".DS_Store")
 *   - "**" not supported (out of scope for v1)
 *
 * We deliberately do NOT pull in minimatch — fewer deps, easier audit.
 */
export function matchesExcludePattern(path, pattern) {
  if (!pattern) return false;
  // Normalize to forward slashes for comparison
  const p = path.replace(/\\/g, '/');
  const pat = pattern.replace(/\\/g, '/');

  if (pat.endsWith('/')) {
    // Directory prefix match — match files inside that dir at any depth
    return p === pat.slice(0, -1) || p.startsWith(pat) || p.includes('/' + pat);
  }
  if (pat.startsWith('*.')) {
    // Extension suffix match
    return p.endsWith(pat.slice(1));
  }
  if (pat.startsWith('*')) {
    return p.endsWith(pat.slice(1));
  }
  if (pat.includes('/')) {
    // Path-anchored exact or prefix match
    return p === pat || p.startsWith(pat + '/');
  }
  // Bare name — match the basename anywhere in the path
  const base = p.split('/').pop();
  return base === pat;
}

export function isExcluded(path, patterns) {
  if (!patterns || patterns.length === 0) return false;
  for (const pat of patterns) {
    if (matchesExcludePattern(path, pat)) return true;
  }
  return false;
}

// ── Stage-list computation ───────────────────────────────────────────────

/**
 * Per protocol §5: stage = (manifest.filesChanged ∩ modifiedFiles) − excludePatterns.
 *
 * Returns the four buckets the runner is required to log:
 *   stage:        files we will actually `git add`
 *   hallucinated: files in the manifest but not in git status (warning)
 *   ignored:      files in git status but not in the manifest (info)
 *   excluded:     files that would have been staged but matched an exclude
 *
 * "Stage what was reported, log what wasn't." — never expands the stage
 * list, never refuses to commit because the agent's list was incomplete.
 */
export function computeStageList(manifest, modifiedFiles) {
  const claimed = manifest.filesChanged || [];
  const excludes = manifest.excludePatterns || [];
  const modSet = modifiedFiles instanceof Set ? modifiedFiles : new Set(modifiedFiles);
  const claimedSet = new Set(claimed.map((p) => p.replace(/\\/g, '/')));

  const stage = [];
  const hallucinated = [];
  const excluded = [];

  for (const claim of claimed) {
    const normalized = claim.replace(/\\/g, '/');
    // Compare against any modified-file path that normalizes the same way
    let inGitStatus = false;
    for (const m of modSet) {
      if (m.replace(/\\/g, '/') === normalized) { inGitStatus = true; break; }
    }
    if (!inGitStatus) {
      hallucinated.push(claim);
      continue;
    }
    if (isExcluded(normalized, excludes)) {
      excluded.push(claim);
      continue;
    }
    stage.push(claim);
  }

  const ignored = [];
  for (const m of modSet) {
    const normalized = m.replace(/\\/g, '/');
    if (!claimedSet.has(normalized)) ignored.push(m);
  }

  return { stage, hallucinated, ignored, excluded };
}

// ── git command wrappers (sync, injectable) ──────────────────────────────

/**
 * Default sync git runner using execFileSync. Throws on non-zero exit.
 * Returns { stdout, stderr, status } on success.
 *
 * Tests inject a fake runGit; production uses this implementation.
 */
// #7486 — `git commit` here runs the repository's pre-commit hooks, which took
// 2-4 min per commit in Orbit (2026-08-25, ~14 attempts), so this caller opts
// out of the 60 s facade default with a bound that still ends a hang.
export const RUNNER_COMMIT_GIT_TIMEOUT_MS = 10 * 60_000;

export function defaultRunGit(cwd, args) {
  const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: RUNNER_COMMIT_GIT_TIMEOUT_MS });
  return { stdout, stderr: '', status: 0 };
}

// ── Main runner-commit orchestrator ──────────────────────────────────────

/**
 * Perform the runner-side commit for one prompt. Pure-ish: every external
 * effect goes through a dep so tests can stub them.
 *
 * @param {object} opts
 * @param {string} opts.worktreePath  cwd to run git in (resolved path to the worktree)
 * @param {(level: 'info'|'warn'|'error', msg: string) => void} opts.log
 * @param {object} [opts.deps] dependency injection for tests
 * @returns {object} { ok, status, commitHash?, manifest?, stage?, hallucinated?, ignored?, excluded?, error? }
 *
 * Synchronous on purpose: every IO call here is sync (execFileSync,
 * readFileSync, renameSync), so an async wrapper would be misleading.
 * Tests still `await` the result — awaiting a non-Promise is a no-op.
 */
export function runRunnerCommit(opts) {
  const { worktreePath, log = () => {} } = opts;
  const deps = opts.deps || {};
  const fsExists = deps.existsSync || existsSync;
  const fsRead = deps.readFileSync || readFileSync;
  const fsRename = deps.renameSync || renameSync;
  const fsUnlink = deps.unlinkSync || unlinkSync;
  const runGit = deps.runGit || ((args, options) => defaultRunGit(worktreePath, args, options));

  const manifestPath = manifestPathFor(worktreePath);
  const stalePath = staleManifestPathFor(worktreePath);

  // 1. Read manifest
  const readResult = readManifest(manifestPath, { existsSync: fsExists, readFileSync: fsRead });
  if (!readResult.ok) {
    log('error', `[runner-commit] ${readResult.status}${readResult.reason ? ` — ${readResult.reason}` : ''}`);
    // Manifest preserved by NOT deleting — caller surfaces commit-blocked status.
    return { ok: false, status: readResult.status, error: readResult.reason || null };
  }
  const manifest = readResult.manifest;
  log('info', `[runner-commit] manifest read — promptNumber=${manifest.promptNumber} files=${manifest.filesChanged.length} agentExitStatus=${manifest.agentExitStatus}`);

  // 2. git status --porcelain
  let statusOut;
  try {
    // Untrimmed: the leading space of a first ` M path` line is its X column.
    const r = runGit(['status', '--porcelain'], { retainFullOutput: true, trimOutput: false });
    if (r.stdoutTruncated) throw new Error('git status data read was truncated');
    statusOut = r.stdout || '';
  } catch (err) {
    log('error', `[runner-commit] git status failed — ${err.message}`);
    return { ok: false, status: 'commit-blocked, staging failed', error: `git status: ${err.message}`, manifest };
  }
  const modified = parseGitStatusPorcelain(statusOut);

  // 3. Compute stage list (intersection, minus excludes)
  const { stage, hallucinated, ignored, excluded } = computeStageList(manifest, modified);

  // 4. Required logging (§8)
  for (const p of stage)        log('info', `[runner-commit] staging: ${p}`);
  for (const p of hallucinated) log('warn', `[runner-commit] agent reported ${p} but it is not modified — skipping`);
  for (const p of ignored)      log('info', `[runner-commit] ignored unrelated dirty file: ${p}`);
  for (const p of excluded)     log('warn', `[runner-commit] excluded by manifest.excludePatterns: ${p}`);

  if (stage.length === 0) {
    log('warn', '[runner-commit] no files to stage — refusing empty commit');
    return { ok: false, status: 'commit-blocked, staging failed', error: 'no files to stage', manifest, stage, hallucinated, ignored, excluded };
  }

  // 5. Stage — always pass an explicit, intersected file list to git add.
  //    Wildcard / repo-wide staging is forbidden by the protocol.
  try {
    runGit(['add', '--', ...stage]);
  } catch (err) {
    log('error', `[runner-commit] git add failed — ${err.message}`);
    return { ok: false, status: 'commit-blocked, staging failed', error: `git add: ${err.message}`, manifest, stage, hallucinated, ignored, excluded };
  }

  // 6. Commit only the manifest-owned pathspec.  The index is shared state;
  // a concurrent run can have staged entries even after our explicit add.
  try {
    runGit(['commit', '--only', '-m', manifest.commitMessage, '--', ...stage]);
  } catch (err) {
    log('error', `[runner-commit] git commit failed — ${err.message}`);
    return { ok: false, status: 'commit-blocked, commit failed', error: `git commit: ${err.message}`, manifest, stage, hallucinated, ignored, excluded };
  }

  // 7. Capture commit hash → state = Committed
  let commitHash;
  try {
    const r = runGit(['rev-parse', 'HEAD']);
    commitHash = (r.stdout || '').trim();
  } catch (err) {
    log('error', `[runner-commit] git rev-parse HEAD failed after commit — ${err.message}`);
    return { ok: false, status: 'commit-blocked, commit failed', error: `rev-parse: ${err.message}`, manifest, stage, hallucinated, ignored, excluded };
  }
  log('info', `[runner-commit] commit created — ${commitHash}`);

  // 8. Mark manifest stale (intermediate state for crash recovery between
  //    Committed and Logged). Caller is responsible for writing the log
  //    entry and then calling finalizeManifestAfterLog().
  try {
    fsRename(manifestPath, stalePath);
  } catch (err) {
    // Non-fatal: the commit happened. Worst case the manifest sits as .json
    // and recovery will see HEAD matches and clean it up.
    log('warn', `[runner-commit] could not rename manifest to .stale — ${err.message}`);
  }

  return {
    ok: true,
    status: 'committed',
    commitHash,
    manifest,
    stage,
    hallucinated,
    ignored,
    excluded,
    manifestPath,
    stalePath,
  };
}

/**
 * Called after the completion log entry has been successfully written with
 * the commit hash. Deletes the stale manifest so we leave a clean
 * `.orbit/`. Idempotent.
 */
export function finalizeManifestAfterLog(worktreePath, deps = {}) {
  const fsExists = deps.existsSync || existsSync;
  const fsUnlink = deps.unlinkSync || unlinkSync;
  const stale = staleManifestPathFor(worktreePath);
  const live = manifestPathFor(worktreePath);
  let removed = false;
  if (fsExists(stale)) { try { fsUnlink(stale); removed = true; } catch { /* ignore */ } }
  if (fsExists(live))  { try { fsUnlink(live);  removed = true; } catch { /* ignore */ } }
  return { removed };
}

// ── Crash recovery ───────────────────────────────────────────────────────

/**
 * On runner startup, scan known worktrees for manifests left over from a
 * prior session. For each found manifest:
 *
 *   - If HEAD message matches manifest.commitMessage AND the completion
 *     log entry already has a real commit hash → delete the manifest. The
 *     prompt is fully Logged; recovery is just cleanup.
 *   - If HEAD message matches BUT the completion log entry lacks the hash
 *     (state = Committed, not yet Logged) → preserve the manifest, log a
 *     warning. The hash backfill is a separate concern with its own race
 *     conditions (see #NEXT-b-recovery completion-log note).
 *   - If HEAD does not match → leave on disk, log a warning, never auto-
 *     recover. A human resolves manually.
 *
 * The age cutoff (default 1h) governs warning verbosity only — we never
 * auto-recover when HEAD doesn't match.
 *
 * @param {object} opts
 * @param {Array<{slug: string, worktreePath: string}>} opts.worktrees
 * @param {(args: {slug, manifest, commitHash}) => Promise<boolean>|boolean} [opts.completeLogEntry]
 *        Informational hook called when HEAD matches AND log has the hash.
 *        Return true to allow deletion (existing behavior). Default: () => true.
 * @param {(args: {slug, manifest, commitHash}) => Promise<boolean>|boolean} [opts.logEntryHasHash]
 *        Returns true if the completion log entry for manifest.promptNumber
 *        already contains the commit hash. Default: () => true (preserves
 *        backward compatibility with tests / callers that don't inject it).
 *        Production wiring in server.js passes defaultLogEntryHasHash().
 * @param {(level, msg) => void} opts.log
 * @param {object} [opts.deps] dep injection
 * @param {number} [opts.maxAgeMsForAutoWarn=3600000]
 * @returns {Promise<Array<object>>} per-worktree result records (for tests)
 */
export async function recoverOrphanedManifests(opts) {
  const {
    worktrees = [],
    completeLogEntry = async () => true,
    logEntryHasHash = async () => true,
    log = () => {},
    maxAgeMsForAutoWarn = 3600 * 1000,
  } = opts;
  const deps = opts.deps || {};
  const fsExists = deps.existsSync || existsSync;
  const fsRead = deps.readFileSync || readFileSync;
  const fsStat = deps.statSync || statSync;
  const fsUnlink = deps.unlinkSync || unlinkSync;
  const runGit = deps.runGit; // required: (cwd, args) => { stdout }

  const results = [];

  for (const wt of worktrees) {
    const slug = wt.slug;
    const worktreePath = wt.worktreePath;
    if (!worktreePath) continue;

    // Two filenames may exist: .json (pre-commit) or .stale.json (post-commit pre-log)
    const candidates = [manifestPathFor(worktreePath), staleManifestPathFor(worktreePath)];
    for (const path of candidates) {
      if (!fsExists(path)) continue;
      let manifest;
      try {
        manifest = JSON.parse(fsRead(path, 'utf8'));
      } catch (err) {
        log('warn', `[runner-commit:recover] ${slug}: cannot parse ${path} — ${err.message}`);
        results.push({ slug, path, action: 'left', reason: 'unparseable' });
        continue;
      }

      let headMessage = '';
      let headHash = '';
      try {
        const r1 = runGit(worktreePath, ['log', '-1', '--format=%s'], { retainFullOutput: true });
        if (r1.stdoutTruncated) throw new Error('git log data read was truncated');
        headMessage = (r1.stdout || '').trim();
        const r2 = runGit(worktreePath, ['rev-parse', 'HEAD']);
        headHash = (r2.stdout || '').trim();
      } catch (err) {
        log('warn', `[runner-commit:recover] ${slug}: git read failed — ${err.message}`);
        results.push({ slug, path, action: 'left', reason: 'git-read-failed' });
        continue;
      }

      const matches = headMessage === (manifest.commitMessage || '');
      if (matches) {
        // Protocol §6 / #NEXT-b-recovery: only delete the manifest when the
        // log entry has the hash. Missing-hash means Committed-but-not-Logged;
        // preserve the manifest so a future recovery (manual or automated)
        // can backfill without losing evidence.
        let hasHash = true;
        try {
          hasHash = await logEntryHasHash({ slug, manifest, commitHash: headHash });
        } catch (err) {
          log('warn', `[runner-commit:recover] ${slug}: logEntryHasHash check threw — ${err.message}; assuming hash present (safe-default)`);
          hasHash = true;
        }
        if (!hasHash) {
          log('warn', `[runner-commit:recover] ${slug}: HEAD matches manifest for #${manifest.promptNumber} (${headHash}) but completion-log entry lacks the commit hash — manifest preserved for backfill`);
          results.push({ slug, path, action: 'left', reason: 'log-missing-hash', commitHash: headHash });
          continue;
        }

        let logged = false;
        try {
          logged = await completeLogEntry({ slug, manifest, commitHash: headHash });
        } catch (err) {
          log('error', `[runner-commit:recover] ${slug}: completeLogEntry threw — ${err.message}`);
          logged = false;
        }
        if (logged) {
          try { fsUnlink(path); } catch { /* ignore */ }
          log('info', `[runner-commit:recover] ${slug}: reconciled ${manifest.promptNumber} → ${headHash} (log entry already has hash)`);
          results.push({ slug, path, action: 'reconciled', commitHash: headHash });
        } else {
          log('warn', `[runner-commit:recover] ${slug}: HEAD matches but log update failed; manifest left in place`);
          results.push({ slug, path, action: 'left', reason: 'log-update-failed' });
        }
      } else {
        // No HEAD match → never auto-recover. Just warn.
        let ageMs = Infinity;
        try {
          const st = fsStat(path);
          ageMs = Date.now() - st.mtimeMs;
        } catch { /* ignore */ }
        const old = ageMs > maxAgeMsForAutoWarn;
        log('warn', `[runner-commit:recover] ${slug}: orphan manifest at ${path} (no HEAD match${old ? ', >1h old' : ''}) — manual reconcile required`);
        results.push({ slug, path, action: 'left', reason: old ? 'no-head-match-stale' : 'no-head-match-recent' });
      }
    }
  }

  return results;
}

// ── Spawn-time preflight decision (#NEXT-b-preflight) ────────────────────

/**
 * Pure decision function: given the current mode and the result of running
 * runGitIndexPreflight against the target worktree, return whether the
 * parent runner should proceed with spawning the agent process.
 *
 *   - Mode not runner → always { allow: true, reason: 'mode-not-runner' }.
 *     The pre-existing spawn-time preflight (src/server.js:~6896, #1873)
 *     runs for all modes and uses the existing 'failed' queue status if
 *     it fails; this helper adds no new gate for non-runner modes.
 *   - Mode runner + preflight passed → { allow: true, reason: 'preflight-passed' }.
 *   - Mode runner + preflight failed/missing → { allow: false, status:
 *     'spawn-blocked, preflight failed', details: [...] }. The caller maps
 *     this onto the existing queue spawn-failure path; this helper does
 *     NOT touch the filesystem, write a manifest, or append to any log.
 *
 * Side-effect free by design — the caller is responsible for queue updates,
 * lock release, etc. Tests assert that calling this function does not
 * write a manifest file, a completion log entry, or any other artifact.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env] for tests
 * @param {{ok: boolean, details?: string[], error?: string}} [opts.preflightResult]
 * @returns {{allow: boolean, status?: string, reason?: string, details?: string[]}}
 */
export function preflightSpawnDecision({ env = process.env, preflightResult } = {}) {
  if (!isRunnerMode(env)) {
    return { allow: true, reason: 'mode-not-runner' };
  }
  if (!preflightResult || preflightResult.ok === false) {
    return {
      allow: false,
      status: 'spawn-blocked, preflight failed',
      reason: 'preflight-failed',
      details: preflightResult?.details || (preflightResult?.error ? [preflightResult.error] : []),
    };
  }
  return { allow: true, reason: 'preflight-passed' };
}

// ── Production helper: read COMPLETION_LOG.md and check for commit hash ──

/**
 * Reads <projectPath>/COMPLETION_LOG.md and returns true if the entry for
 * the given promptNumber has a real commit hash (≥7 hex chars), false if
 * the entry is missing, the Commit field is null/pending/empty, or the
 * file is unreadable. Safe-default on errors is false (preserve manifest).
 *
 * Used by server.js's runner-mode startup recovery hook. Tests use a
 * stubbed `logEntryHasHash` instead and never exercise this helper, but
 * it is exported so server.js (and future log-rewrite work) can share it.
 */
export function defaultLogEntryHasHash({ projectPath, promptNumber, completionLogFilename = 'COMPLETION_LOG.md', deps = {} } = {}) {
  if (!projectPath || promptNumber == null) return false;
  const logPath = join(projectPath, completionLogFilename);
  let content;
  try {
    if (typeof deps.readFileSync === 'function') {
      // Explicit test seam: injected fake filesystem readers never touch a
      // production completion-log path.
      if (typeof deps.existsSync === 'function' && !deps.existsSync(logPath)) return false;
      content = deps.readFileSync(logPath, 'utf8');
    } else {
      const snapshot = readCompletionLog(logPath);
      if (snapshot.existingFiles.length === 0) return false;
      content = snapshot.content;
    }
  } catch { return false; }

  // Find the prompt's section heading. Accepts forms:
  //   ## #1875 — Title
  //   ## #1875
  //   ## PROMPT #1875
  //   ## #NEXT-b — Title  (string prompt numbers)
  const escaped = String(promptNumber).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRe = new RegExp(`^##\\s+(?:PROMPT\\s+)?#?${escaped}(?:\\b|\\s|$|—|-)`, 'mi');
  const m = headingRe.exec(content);
  if (!m) return false;

  // Body of this entry = from heading to the next "## " or EOF
  const startIdx = m.index + m[0].length;
  const afterStart = content.slice(startIdx);
  const nextIdx = afterStart.search(/^##\s/m);
  const body = nextIdx >= 0 ? afterStart.slice(0, nextIdx) : afterStart;

  // Find Commit: field. Accept **Commit:** value or plain Commit: value.
  const commitRe = /^\s*\*?\*?Commit:\*?\*?\s*(.+?)\s*$/m;
  const c = commitRe.exec(body);
  if (!c) return false;
  const value = c[1].trim();
  if (!value) return false;
  if (/^null$|^none$|^pending$|^tbd$|^n\/a$|^\(this commit\)$|^\(pending\)$/i.test(value)) return false;
  // Real hash: ≥7 hex characters (matches abbreviated and full SHA1 forms)
  return /^[0-9a-f]{7,}/i.test(value);
}

/**
 * #5406 — publishing is deliberately separate from commit creation. Callers
 * persist this structured result before final verdict resolution; a successful
 * push exit is never treated as proof without the resolver's post-fetch ancestry.
 */
export async function runRunnerPublish({
  worktreePath,
  commitResult,
  projectConfig = {},
  runGit = (args) => defaultRunGit(worktreePath, args),
  recoveryWait,
  recoveryDelaysMs,
  now,
  log,
} = {}) {
  const commit = commitResult?.commitHash || commitResult?.commit || null;
  return publishAndInspectCommit({
    cwd: worktreePath,
    commit,
    project: projectConfig,
    runGit: (args, _cwd, options) => runGit(args, options),
    recoveryWait,
    recoveryDelaysMs,
    now,
    log,
  });
}

// ── Convenience for tests / callers building a deps bag ──────────────────

export const _internal = {
  parseGitStatusPorcelain,
  parseGitStatusPorcelainZ,
  matchesExcludePattern,
  isExcluded,
  validateManifestSchema,
  defaultLogEntryHasHash,
};
