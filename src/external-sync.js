// ============================================================
// Orbit — External Completion Sync
// ============================================================
// Detects git commits with prompt numbers that aren't tracked
// in COMPLETION_LOG.md and auto-imports minimal entries for them.
//
// This catches prompts run directly in Claude Code terminal
// (outside the Orbit queue) where Claude made commits but either
// didn't write a COMPLETION_LOG entry or the entry was missed.
//
// Strategy:
//   1. Read recent git commits for each project
//   2. Find commits whose prompt number (#NNN) is absent from COMPLETION_LOG.md
//   3. Verify the commit actually changed files within the project's directory
//   4. Skip cross-project commits (touching multiple registered project dirs)
//   5. Append a minimal entry with [external] notation
//
// Run as bounded maintenance every 5 minutes per project.

import { spawn } from './managed-child-process.js';
import { join } from 'node:path';
import { log } from './logger.js';
import { BACKGROUND_MAINTENANCE_IO_LANE } from './io-governor.js';
import { runGitInWorker } from './git-executor.js';
import { appendExternalEntry, readCompletionLog, readExternalEntries } from './completion-log.js';
import { enqueueCanonicalTrackedChange } from './canonical-tracked-publication.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { physicalRelativePath } from './physical-path-identity.js';

// How many recent commits to scan per project
const GIT_LOG_LIMIT = 100;
const EXTERNAL_SYNC_POLL_MAX_RUNTIME_MS = 30_000;
const EXTERNAL_SYNC_POLL_MAX_PROJECTS = 3;
const EXTERNAL_SYNC_POLL_GIT_BUDGET = 6;
let _externalSyncProjectCursor = 0;
const _legacyCleanupVerified = new Set();
const _LEGACY_CLEANUP_VERIFIED_CAP = 5000;

function _markLegacyCleanupVerified(key) {
  if (_legacyCleanupVerified.size >= _LEGACY_CLEANUP_VERIFIED_CAP) _legacyCleanupVerified.clear();
  _legacyCleanupVerified.add(key);
}

function _externalSyncShouldStop(options = {}) {
  if (options.signal?.aborted) return true;
  if (typeof options.shouldStop === 'function' && options.shouldStop()) return true;
  return false;
}

/**
 * #2922r: run a git command ASYNCHRONOUSLY (non-blocking spawn) and resolve its
 * exit status + stdout. The poller previously used spawnSync for git log /
 * rev-parse / diff-tree — each one BLOCKS the Node event loop for the duration of
 * the git process. Across 14 projects (a git-log each) plus a git-diff-tree per
 * candidate commit, a single poll blocked the loop ~8s (the "Orbit not responding"
 * freeze, confirmed lockstep server+main stalls). Async spawn lets the loop stay
 * responsive while git runs in the child process. Never rejects — resolves
 * {status:1, stdout:''} on any failure so callers keep their try/catch-free flow.
 * @param {string[]} gitArgs
 * @param {string} cwd
 * @param {number} timeoutMs
 * @returns {Promise<{status:number, stdout:string}>}
 */
function runGit(gitArgs, cwd, timeoutMs = 8000) {
  return runGitInWorker(cwd, gitArgs, {
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    label: 'external-sync',
  }).then(result => ({ status: result.status, stdout: String(result.stdout || '') }))
    .catch(() => ({ status: 1, stdout: '' }));
}

// Regex patterns for extracting prompt numbers from commit subjects
// Matches: "#451 — Fix: ...", "PROMPT #451 — ...", "[Orbit] PROMPT #451 ..."
const PROMPT_NUM_IN_COMMIT_RE = /(?:^|\s)(?:PROMPT\s*)?#(\d+[a-z]?)(?:\s|$|—|-)/i;

// "Update COMPLETION_LOG for #NNN" — these are meta commits, skip them
const META_COMMIT_RE = /update\s+completion.?log\s+for\s+#\d+/i;

// Maintenance commits that are not feature prompts — skip these
const MAINTENANCE_COMMIT_RE = /^(?:chore|docs|security):|fix\s+typo|gitignore/i;

// Heading regex — matches existing entries in COMPLETION_LOG.md
const HEADING_RE = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]?)(?:\s|$)/im;

/**
 * Check whether a COMPLETION_LOG.md already has an entry for a given prompt
 * number that has real (non-generic) notes — i.e., not the "Imported from git
 * log" placeholder.  Used to prevent the importer from clobbering real entries
 * that weren't caught by the heading-regex match in getKnownPromptNumbers.
 *
 * @param {string} content  — full COMPLETION_LOG.md text (read once per pass)
 * @param {string} numLabel  — lowercase, e.g. "185", "175b"
 * @returns {boolean}
 */
function hasRealNotesForNumber(content, numLabel) {
  try {
    const lines = String(content || '').split('\n');
    // Walk file looking for any heading that mentions this number, then check Notes
    let inSection = false;
    for (const line of lines) {
      // Detect any heading line — doesn't have to match the strict HEADING_RE,
      // just needs to contain #<numLabel> to be safe
      if (/^#{1,4}\s/.test(line)) {
        const headingNumM = line.match(/^#{1,4}[^#]*#(\d+[a-z]?)\b/i);
        inSection = !!(headingNumM && headingNumM[1].toLowerCase() === numLabel);
        continue;
      }
      if (!inSection) continue;
      const notesM = line.match(/\*\*Notes:\*\*\s*(.*)/);
      if (notesM) {
        const notes = notesM[1].trim();
        if (notes && !notes.startsWith('Imported from git log')) return true;
      }
    }
    return false;
  } catch { return false; }
}

/**
 * Get the set of prompt numbers already present in a COMPLETION_LOG.md file.
 * @param {string} content  — full COMPLETION_LOG.md text (read once per pass)
 * @returns {Set<string>} lowercase prompt number strings e.g. "451", "450a"
 */
function getKnownPromptNumbers(content) {
  const known = new Set();
  try {
    let match;
    const re = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]?)(?:\s|$)/gim;
    while ((match = re.exec(content)) !== null) {
      known.add(match[1].toLowerCase());
    }
  } catch { /* file may not exist */ }
  return known;
}

/**
 * Run git log and return recent commits for a project.
 * Uses "-- ." to scope the log to files within the project directory only,
 * preventing commits from other projects in a monorepo from being returned.
 * @param {string} projectPath
 * @returns {Array<{hash: string, subject: string, date: string}>}
 */
async function getRecentCommits(projectPath) {
  try {
    const result = await runGit(
      ['log', `--max-count=${GIT_LOG_LIMIT}`, '--pretty=format:%H|%s|%aI', '--no-merges', '--', '.'],
      projectPath,
      8000
    );
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [hash, ...rest] = line.split('|');
        // Last segment is the ISO date, everything in between is the subject
        const date = rest[rest.length - 1];
        const subject = rest.slice(0, -1).join('|');
        return { hash: hash.trim(), subject: subject.trim(), date: date.trim() };
      });
  } catch {
    return [];
  }
}

/**
 * Get the git root directory for a given project path.
 * @param {string} projectPath
 * @returns {string|null} normalized git root path, or null if not a git repo
 */
async function getGitRoot(projectPath) {
  try {
    const result = await runGit(['rev-parse', '--show-toplevel'], projectPath, 5000);
    if (result.status !== 0 || !result.stdout) return null;
    return result.stdout.trim().replace(/\\/g, '/');
  } catch {
    return null;
  }
}

/**
 * Get the files changed in a specific commit as an array.
 * Returns null if the git command fails (e.g. unknown hash).
 * @param {string} projectPath
 * @param {string} hash
 * @returns {string[]|null} paths relative to git root, or null on failure
 */
async function getChangedFilesRaw(projectPath, hash) {
  try {
    const result = await runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', hash], projectPath, 5000);
    if (result.status !== 0) return null;
    return (result.stdout || '').trim().split('\n').filter(Boolean).map(f => f.replace(/\\/g, '/'));
  } catch {
    return null;
  }
}

/**
 * Compute the relative directory prefix of a project within its git root.
 * Returns '' if the project IS the git root (all files match).
 * Returns null if the project is not under the git root.
 * Returns e.g. 'BLC/' if the project is at gitRoot/BLC.
 * Comparison is case-insensitive to handle Windows path capitalisation
 * differences between what git reports and what the config stores.
 * @param {string} gitRoot - normalized (forward slashes, no trailing slash)
 * @param {string} projectPath - may use backslashes or forward slashes
 * @returns {string|null}
 */
export function getProjectDirPrefix(gitRoot, projectPath) {
  const relativePath = physicalRelativePath(gitRoot, projectPath);
  if (relativePath === null) return null;
  return relativePath ? `${relativePath.replace(/\\/g, '/')}/` : '';
}

/**
 * Check whether any of the changed files fall within the project's directory.
 * File-path comparison is case-insensitive to handle Windows path casing.
 * @param {string[]} changedFiles - paths relative to git root (forward slashes)
 * @param {string|null} dirPrefix - from getProjectDirPrefix
 * @returns {boolean}
 */
function changedFilesTouchProject(changedFiles, dirPrefix) {
  if (dirPrefix === null) return false;
  if (dirPrefix === '') return true; // project IS the git root — all files match
  const prefixLower = dirPrefix.toLowerCase();
  return changedFiles.some(f => f.toLowerCase().startsWith(prefixLower));
}

/**
 * Check whether any changed files fall within a different (other) project's dir.
 * Used to detect cross-project commits.
 * @param {string[]} changedFiles
 * @param {string} currentPrefix - current project's prefix (may be '')
 * @param {string[]} otherPrefixes - prefixes of all other registered projects
 * @returns {boolean}
 */
function changedFilesTouchOtherProject(changedFiles, currentPrefix, otherPrefixes) {
  return otherPrefixes.some(prefix => {
    if (!prefix || prefix === currentPrefix) return false;
    const prefixLower = prefix.toLowerCase();
    return changedFiles.some(f => f.toLowerCase().startsWith(prefixLower));
  });
}

/**
 * Retroactively remove bad [external] entries from a COMPLETION_LOG.md.
 * "Bad" means the commit's changed files don't include anything in the project's dir.
 * Only removes entries generated by buildEntry (strict format match).
 *
 * @param {string} logPath
 * @param {string} projectPath
 * @param {string|null} dirPrefix - from getProjectDirPrefix
 * @returns {number} count of entries removed
 */
async function cleanupBadExternalEntries(logPath, projectPath, dirPrefix, options = {}) {
  if (dirPrefix === null) return 0;
  // Explicit single-family mutation: cleanup rewrites only the legacy external section.
  let content = readCompletionLog(logPath, { scope: 'family', includeRotated: false }).sources[0]?.active.content;
  if (content == null) return 0;
  let removed = 0;

  // Match entries generated by buildEntry — very specific format ending with [external]
  // Heading + exactly 5 **Field:** lines + blank line + ---\n
  // This won't accidentally match manually-written entries.
  const EXTERNAL_ENTRY_RE =
    /## PROMPT #(\d+[a-z]?) — [^\n]*\n\*\*Status:\*\*[^\n]*\n\*\*Date:\*\*[^\n]*\n\*\*Commit:\*\*[ \t]+([a-f0-9]{7,40})[ \t]*\n\*\*Files changed:\*\*[^\n]*\n\*\*Notes:\*\*[^\n]*\[external\][^\n]*\n\n---\n/gi;

  const toRemove = [];
  let match;

  while ((match = EXTERNAL_ENTRY_RE.exec(content)) !== null) {
    if (_externalSyncShouldStop(options)) break;
    const numLabel = match[1];
    const hash = match[2];
    const cleanupKey = `${String(projectPath).toLowerCase()}|${String(hash).toLowerCase()}`;
    if (_legacyCleanupVerified.has(cleanupKey)) continue;
    if (options.gitBudget && options.gitBudget.remaining <= 0) break;
    if (options.gitBudget) options.gitBudget.remaining -= 1;

    const changedFiles = await getChangedFilesRaw(projectPath, hash);
    if (changedFiles === null) continue; // can't verify — leave it alone
    _markLegacyCleanupVerified(cleanupKey);

    if (!changedFilesTouchProject(changedFiles, dirPrefix)) {
      toRemove.push({ start: match.index, end: match.index + match[0].length, numLabel, hash });
    }
  }

  if (toRemove.length === 0) return 0;

  // Remove in reverse order for the snapshot used to decide which entries are
  // invalid. The actual write below re-reads under the shared completion-log
  // lock and removes only the same verified (number, hash) keys.
  toRemove.sort((a, b) => b.start - a.start);
  for (const { start, end, numLabel } of toRemove) {
    content = content.slice(0, start) + content.slice(end);
    removed++;
    log(`[external-sync] cleanup: removed bad external entry #${numLabel} from ${logPath}`);
  }

  const removals = new Set(toRemove.map(({ numLabel, hash }) => `${numLabel}|${hash}`.toLowerCase()));
  // #7607: the removal is published through the canonical funnel instead of
  // being written into the registered checkout. Before this it called
  // protectedMutate on `project.path` and never committed (deaa56362, #6409),
  // which is one of the writers that left COMPLETION_LOG.md modified with no
  // commit in the Orbit and Image Studio canonical checkouts (2026-09-17).
  const outcome = await publishExternalLogChange({
    project: options.project || null,
    projectSlug: options.projectSlug || null,
    projectPath,
    logPath,
    message: `[orbit skip] remove ${toRemove.length} cross-project external completion entr${toRemove.length === 1 ? 'y' : 'ies'}`,
    apply: (targetPath) => {
      const currentText = readFileSync(targetPath, 'utf8');
      const next = currentText.replace(EXTERNAL_ENTRY_RE, (block, numLabel, hash) =>
        removals.has(`${numLabel}|${hash}`.toLowerCase()) ? '' : block);
      if (next === currentText) return false;
      writeFileSync(targetPath, next, 'utf8');
      return true;
    },
  });
  if (outcome?.ok === false) {
    log(`[external-sync] cleanup unpublished (${outcome.reason}); the next pass retries it`);
    return 0;
  }
  return removed;
}

/**
 * Publish a change to a project's completion-log family through the shared
 * canonical funnel (#7607). The mutation runs inside the funnel's detached
 * publication worktree; nothing is written in, or committed on, the registered
 * checkout.
 */
async function publishExternalLogChange({ project, projectSlug, projectPath, logPath, message, apply }) {
  const relative = String(logPath).slice(String(projectPath).length)
    .replace(/\\/g, '/').replace(/^\/+/, '') || 'COMPLETION_LOG.md';
  const archiveRelative = relative.replace(/\.md$/i, '') + '.archive.md';
  return enqueueCanonicalTrackedChange({
    batchKey: 'completion-log',
    projectSlug: projectSlug || project?.slug || null,
    project: project || {},
    projectRoot: projectPath,
    paths: [relative, archiveRelative],
    message,
    runGit: (cwd, args, gitOptions = {}) => runGitInWorker(cwd, args, gitOptions),
    log,
    mutate: (worktreePath) => {
      const target = join(worktreePath, ...relative.split('/'));
      if (!existsSync(target)) return { changed: false };
      return { changed: apply(target, worktreePath) === true };
    },
  });
}

/**
 * Extract a clean description from a commit subject.
 * Strips leading project tag, prompt number, and dash/em-dash separators.
 *   "#451 — Fix: Foo" → "Fix: Foo"
 *   "[Orbit] PROMPT #451 — Fix: Foo" → "Fix: Foo"
 *   "#451" → "Prompt 451"
 * @param {string} subject
 * @param {string} numLabel  — e.g. "451"
 * @returns {string}
 */
function extractDescription(subject, numLabel) {
  // Remove leading [ProjectTag] prefix
  let s = subject.replace(/^\[.*?\]\s*/, '').trim();
  // Remove PROMPT keyword
  s = s.replace(/^PROMPT\s+/i, '').trim();
  // Remove #NNN
  s = s.replace(new RegExp(`^#${numLabel}\\b`, 'i'), '').trim();
  // Remove leading dash / em-dash / colon separators
  s = s.replace(/^[\s\u2014\u2013—\-:]+/, '').trim();
  return s || `Prompt ${numLabel}`;
}

/**
 * Build a COMPLETION_LOG.md entry block for an external commit.
 * @param {string} numLabel   — e.g. "451"
 * @param {string} description
 * @param {string} hash
 * @param {string} date       — ISO 8601 timestamp from git
 * @param {string} files
 * @returns {string}
 */
function buildEntry(numLabel, description, hash, date, files) {
  const shortHash = hash.slice(0, 7);
  return [
    `## PROMPT #${numLabel} — ${description}`,
    `**Status:** ✅ Shipped`,
    `**Date:** ${date}`,
    `**Commit:** ${shortHash}`,
    `**Files changed:** ${files}`,
    `**Notes:** Imported from git log — not run via Orbit queue [external].`,
    ``,
    `---`,
    ``,
  ].join('\n');
}

/**
 * Sync external completions for a single project.
 * Reads git log, finds prompt numbers not in COMPLETION_LOG.md, appends entries.
 * Only imports commits that actually changed files within the project's directory.
 * Skips cross-project commits (touching multiple registered project dirs).
 * Also retroactively removes any previously imported bad entries.
 *
 * @param {string} slug
 * @param {object} project  — project config with .path, .completion_log
 * @param {object} allProjects — full projects map (for cross-project detection)
 * @returns {number} count of entries added
 */
// #2922r: session-scoped NEGATIVE cache of commit hashes already determined to be
// non-importable (can't inspect / doesn't touch this project / cross-project).
// Without it, every such commit in the recent-100 window re-ran `git diff-tree`
// on EVERY 5-min poll forever — the per-pass cap only bounded successful ADDS, not
// the expensive git spawns on rejected candidates, so a monorepo's many
// cross-project commits froze the loop ~8s every poll. Cached → examined once per
// session, then skipped for ~free. Bounded so it can't grow without limit.
const _nonImportable = new Set();
const _NON_IMPORTABLE_CAP = 5000;
function _markNonImportable(key) {
  if (_nonImportable.size >= _NON_IMPORTABLE_CAP) _nonImportable.clear();
  _nonImportable.add(key);
}

export async function syncExternalCompletions(slug, project, allProjects = {}, gitBudget = null, {
  isQueueOwnedPromptNumber = null,
  signal = null,
  shouldStop = null,
} = {}) {
  try {
    if (!project?.path) return 0;
    const stopOptions = { signal, shouldStop };
    if (_externalSyncShouldStop(stopOptions)) return 0;

    const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');

    // Determine git root and this project's directory prefix within the repo
    const gitRoot = await getGitRoot(project.path);
    if (_externalSyncShouldStop(stopOptions)) return 0;
    const dirPrefix = gitRoot ? getProjectDirPrefix(gitRoot, project.path) : null;

    // Compute prefixes for all OTHER registered projects (for cross-project detection)
    const otherPrefixes = Object.entries(allProjects)
      .filter(([s]) => s !== slug)
      .map(([, p]) => {
        if (!p?.path || !gitRoot) return null;
        return getProjectDirPrefix(gitRoot, p.path);
      })
      .filter(p => p !== null && p !== '');

    // Retroactive cleanup — remove any previously imported bad entries
    if (dirPrefix !== null) {
      const cleaned = await cleanupBadExternalEntries(logPath, project.path, dirPrefix, {
        ...stopOptions,
        gitBudget,
        project,
        projectSlug: slug,
      });
      if (cleaned > 0) {
        log(`[external-sync] ${slug}: removed ${cleaned} bad external entry(ies)`);
      }
    }

    // #2922r: read the COMPLETION_LOG ONCE per pass (async, non-blocking) and derive
    // both knownNums and the per-candidate notes-check from it — previously each
    // getKnownPromptNumbers + every hasRealNotesForNumber call did its own synchronous
    // full-file readFileSync, blocking the loop across 14 large logs every poll.
    const logContent = readCompletionLog(logPath).content;
    const knownNums = getKnownPromptNumbers(logContent);

    // Build set of commit hashes already in the external table — prevents
    // re-importing entries that were migrated out of the main log.
    // #2922q: appendExternalEntry stores the hash truncated to 8 chars
    // (completion-log.js), but the skip-check below compared a 7-char prefix —
    // 7 ≠ 8, so the lookup NEVER matched and every already-imported commit was
    // re-imported on every 5-min poll, re-running git diff-tree across the whole
    // backlog forever (the confirmed residual ~8s event-loop freeze). Normalise
    // BOTH sides to a 7-char lowercase prefix so dedup actually works.
    const existingExternal = readExternalEntries(logPath);
    const _hkey = (h) => String(h || '').toLowerCase().slice(0, 7);
    const knownExternalCommits = new Set(existingExternal.map(e => _hkey(e.commit)));

    const commits = await getRecentCommits(project.path);

    if (commits.length === 0) return 0;

    let added = 0;
    // #7607: entries accumulate here and publish as ONE funnel change per pass.
    const pendingExternal = [];
    // #2922p: cap the EXPENSIVE work per pass. A large backlog (e.g. 45 DanceOS commits
    // discovered at once) ran 45 synchronous `git diff-tree` spawns + file appends
    // back-to-back, blocking the Node event loop ~14s (the confirmed freeze cause with
    // Memtrace ruled out). Process at most a handful per pass; the rest stay untracked
    // and are picked up on the next poll, so the catch-up spreads out instead of
    // freezing. Steady state (0-2 new commits/pass) is unaffected.
    const _MAX_ADDS_PER_PASS = 6;

    for (const { hash, subject, date } of commits) {
      if (_externalSyncShouldStop(stopOptions)) break;
      if (added >= _MAX_ADDS_PER_PASS) { log(`[external-sync] ${slug}: per-pass cap (${_MAX_ADDS_PER_PASS}) reached — deferring the rest to the next poll`); break; }
      // Skip meta commits (log updates)
      if (META_COMMIT_RE.test(subject)) continue;

      // Skip maintenance commits — not feature prompts
      if (MAINTENANCE_COMMIT_RE.test(subject)) continue;

      // Extract prompt number from commit message
      const m = subject.match(PROMPT_NUM_IN_COMMIT_RE);
      if (!m) continue;

      const numLabel = m[1].toLowerCase();

      // Skip if already tracked in main log
      if (knownNums.has(numLabel)) continue;

      // Settlement-class guard (2026-08-06, book q372): a commit whose subject
      // carries a prompt number that ANY queue row in this project has ever
      // owned is queue work, never external. The old log-only check raced
      // in-flight runs — the commit exists for minutes before finalization
      // writes the log, and a poll landing in that window claimed the run's
      // own commit, which then broke attribution ("work present but
      // uncommitted") and settled the row evidence_incomplete.
      if (typeof isQueueOwnedPromptNumber === 'function' && isQueueOwnedPromptNumber(slug, numLabel)) {
        _markNonImportable(_hkey(hash));
        continue;
      }

      // Skip if this commit hash is already in the external table
      const shortHash = _hkey(hash);
      if (knownExternalCommits.has(shortHash)) {
        continue; // #2922f: per-commit skip log removed - hundreds of synchronous log writes froze the event loop
      }

      // #2922r: skip commits already proven non-importable this session — BEFORE any
      // git call. This is what stops the permanent per-poll git-diff-tree churn.
      if (_nonImportable.has(shortHash)) continue;

      // Extra guard: never overwrite an entry that has real (non-generic) notes,
      // even if the heading format wasn't recognized by getKnownPromptNumbers.
      if (logContent && hasRealNotesForNumber(logContent, numLabel)) {
        knownNums.add(numLabel); // prevent repeated checks in this run
        continue; // #2922f: per-commit skip log removed (event-loop flood)
      }

      // #2922r: bound the EXPENSIVE git-diff-tree calls across the WHOLE poll (shared
      // budget across all projects). When exhausted, defer the rest to the next poll
      // rather than spawning git for every remaining candidate. Async spawn means the
      // loop never blocks, but the budget still caps how many git processes one poll
      // kicks off. A commit not yet examined stays uncached, so it's retried next poll.
      if (gitBudget && gitBudget.remaining <= 0) {
        log(`[external-sync] ${slug}: git-call budget exhausted — deferring the rest to the next poll`);
        break;
      }
      if (gitBudget) gitBudget.remaining--;

      // Get files changed in this commit (async — does not block the event loop)
      const changedFiles = await getChangedFilesRaw(project.path, hash);
      if (_externalSyncShouldStop(stopOptions)) break;
      if (changedFiles === null) { _markNonImportable(shortHash); continue; } // can't inspect commit — skip

      // Only import if at least one changed file is within this project's directory.
      // When dirPrefix is null we cannot determine the project's position within the
      // repo — skip rather than allowing all commits through (safer default).
      if (dirPrefix === null || !changedFilesTouchProject(changedFiles, dirPrefix)) {
        _markNonImportable(shortHash);
        continue; // #2922f: per-commit skip log removed (event-loop flood)
      }

      // Skip cross-project commits — they touch multiple registered project dirs
      if (changedFilesTouchOtherProject(changedFiles, dirPrefix ?? '', otherPrefixes)) {
        _markNonImportable(shortHash);
        continue; // #2922f: per-commit skip log removed (event-loop flood)
      }

      // Valid single-project external entry — write to external table (not main log)
      const description = extractDescription(subject, numLabel);

      // #7607: collected here and published once per pass through the canonical
      // funnel. appendExternalEntry used to write project.path's tracked log
      // directly and leave it uncommitted.
      pendingExternal.push({
        commit:      hash,
        description,
        date:        date.slice(0, 10),
        source:      slug,
      });
      knownNums.add(numLabel);       // prevent duplicates within the same run (by number)
      knownExternalCommits.add(shortHash); // prevent duplicates within the same run (by hash)
      added++;
      log(`[external-sync] ${slug}: queued ${shortHash} (#${numLabel}) for the external table`);
    }

    if (pendingExternal.length > 0) {
      const entries = pendingExternal.slice();
      const outcome = await publishExternalLogChange({
        project,
        projectSlug: slug,
        projectPath: project.path,
        logPath,
        message: `[orbit skip] external completions: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} for ${slug}`,
        apply: (targetPath) => {
          // appendExternalEntry is idempotent per commit hash, so replaying the
          // batch after a contention rebuild cannot duplicate a row.
          for (const entry of entries) appendExternalEntry(targetPath, entry);
          return true;
        },
      });
      if (outcome?.ok === false) {
        log(`[external-sync] ${slug}: ${entries.length} external entr${entries.length === 1 ? 'y is' : 'ies are'} unpublished (${outcome.reason}); the next poll retries them`);
        return 0;
      }
    }

    return added;
  } catch (err) {
    log(`[external-sync] ${slug}: error — ${err.message}`);
    return 0;
  }
}

/**
 * Run a full sync pass across all projects.
 * @param {() => object} getConfig  — returns the live config object with .projects
 */
export async function runExternalSyncPass(getConfig, passOpts = {}) {
  try {
    const config = getConfig();
    const projects = config?.projects || {};
    // #2922r: one shared git-diff-tree budget for the WHOLE poll, across all projects
    // (so danceos + orbit + … can't collectively spawn dozens of git processes in a
    // single poll). Async spawns keep the loop responsive; this just caps fan-out.
    const gitBudget = { remaining: Math.max(1, Number(passOpts.maxGitCalls) || 40) };
    const projectEntries = Object.entries(projects);
    if (projectEntries.length === 0) return;
    const maxProjects = Math.min(
      projectEntries.length,
      Math.max(1, Number(passOpts.maxProjectsPerPass) || projectEntries.length),
    );
    const startedAt = Date.now();
    const configuredRuntimeMs = Number(passOpts.maxRuntimeMs);
    const maxRuntimeMs = Number.isFinite(configuredRuntimeMs) && configuredRuntimeMs > 0
      ? configuredRuntimeMs
      : Number.POSITIVE_INFINITY;
    const shouldStop = () => (
      passOpts.signal?.aborted === true
      || Date.now() - startedAt >= maxRuntimeMs
    );
    const syncProject = typeof passOpts.syncProject === 'function'
      ? passOpts.syncProject
      : syncExternalCompletions;
    let processed = 0;
    while (processed < maxProjects && !shouldStop()) {
      const projectIndex = (_externalSyncProjectCursor + processed) % projectEntries.length;
      const [slug, project] = projectEntries[projectIndex];
      const added = await syncProject(slug, project, projects, gitBudget, {
        ...passOpts,
        shouldStop,
      });
      if (added > 0) {
        log(`[external-sync] ${slug}: added ${added} external completion(s)`);
      }
      processed += 1;
    }
    if (processed > 0) {
      _externalSyncProjectCursor = (_externalSyncProjectCursor + processed) % projectEntries.length;
    }
    if (shouldStop()) {
      log(`[external-sync] pass bounded after ${Date.now() - startedAt}ms projects=${processed}/${projectEntries.length} git_remaining=${gitBudget.remaining}`);
    }
  } catch (err) {
    log(`[external-sync] sync pass error: ${err.message}`);
  }
}

/**
 * Start a polling interval that runs external sync every 5 minutes.
 * The first pass waits for the normal interval; external import is maintenance,
 * not dashboard startup work.
 *
 * @param {() => object} getConfig  — returns the live config object
 * @param {number} [intervalMs=300000]  — default 5 minutes
 * @returns {NodeJS.Timeout} the interval handle (call clearInterval to stop)
 */
export function startExternalSyncPoller(getConfig, intervalMs = 5 * 60_000, opts = {}) {
  const runPass = (signal = null) => {
    const boundedPassOptions = {
      ...opts,
      signal,
      maxRuntimeMs: Number(opts.maxRuntimeMs) || EXTERNAL_SYNC_POLL_MAX_RUNTIME_MS,
      maxProjectsPerPass: Number(opts.maxProjectsPerPass) || EXTERNAL_SYNC_POLL_MAX_PROJECTS,
      maxGitCalls: Number(opts.maxGitCalls) || EXTERNAL_SYNC_POLL_GIT_BUDGET,
    };
    if (opts?.ioGovernor && typeof opts.ioGovernor.run === 'function') {
      return opts.ioGovernor.run('externalSync.poller', governedSignal => runExternalSyncPass(getConfig, {
        ...boundedPassOptions,
        signal: governedSignal,
      }), {
        coalesce: true,
        priority: 5,
        lane: BACKGROUND_MAINTENANCE_IO_LANE,
        abortable: true,
        maxRuntimeMs: boundedPassOptions.maxRuntimeMs,
      });
    }
    return runExternalSyncPass(getConfig, boundedPassOptions);
  };

  const requestPass = (reason) => {
    if (opts?.bootReadinessGate?.request) {
      return opts.bootReadinessGate.request('external-sync', runPass, { coalesce: true });
    }
    return runPass();
  };

  // External commit discovery is not boot-critical. The old immediate pass
  // could scan every registered project for five minutes as soon as the
  // readiness cap opened, starving the renderer that was still trying to paint.
  const handle = setInterval(() => { void requestPass('periodic').catch(() => {}); }, intervalMs);
  // Don't block Node.js exit
  if (handle.unref) handle.unref();

  log(`[external-sync] Poller started (interval: ${intervalMs / 1000}s, first pass deferred; bounded maintenance mode)`);
  return handle;
}
