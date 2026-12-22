// ============================================================
// Orbit — Canonical Filesystem Paths
// ============================================================
// Single source of truth for every ~/.orbit/ path used across
// the codebase. Import what you need; never hardcode paths.
//
// Rules:
//   - No Electron imports (pure Node.js)
//   - No default export
//   - No directory creation in module body
//   - ensureOrbitDirs() is synchronous (mkdirSync)

import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';

// ── Sandbox mode ─────────────────────────────────────────────
// Active when --sandbox CLI arg is present OR ORBIT_SANDBOX=1 env var is set.
// The main Electron process detects via process.argv; spawned server processes
// detect via process.env.ORBIT_SANDBOX propagated from the parent.
export const isSandboxMode = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';

// ── Base directory ───────────────────────────────────────────
export const orbitDir        = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');

// ── Config + data files ─────────────────────────────────────
export const configPath      = join(orbitDir, 'config.json');
export const vaultPath       = join(orbitDir, 'vault.json');
export const vaultKeyPath    = join(orbitDir, 'vault-key');
// Layer C key-check verifier (one-way scrypt of the master password).
// Written on every successful rekey/init; read at prime time as a cheap
// fast-path before the full decrypt verification. See audit-vault-key-drift.md.
export const vaultKeycheckPath = join(orbitDir, 'vault-keycheck.json');
// User-pinned key anchor (one-way scrypt verifier). Written only by an
// explicit "Set a master password" / "Re-pin" action.
export const vaultPinPath      = join(orbitDir, 'vault-key-pin.json');
// Cross-process cache-generation counter. Bumped on every master-password
// change so a process with a stale in-memory cache re-primes before writing.
export const vaultCacheGenPath = join(orbitDir, 'vault-cache-gen');
// One-time nudge marker: written when a backup is produced with no recovery
// passphrase set, so the user is told their backups are not restorable.
export const vaultRecoveryNudgePath = join(orbitDir, 'vault-recovery-nudge.json');
export const creditsPath     = join(orbitDir, 'credits.json');
export const queueDb         = join(orbitDir, 'queue.db');
export const ledgerDb        = join(orbitDir, 'ledger.db');
// Commit-time attribution receipts. A run-scoped post-commit hook writes here
// before settlement so commit identity survives a server/DB interruption.
export const runCommitRecordsDir = join(orbitDir, 'run-commit-records');
export const mobileBuildsDb = join(orbitDir, 'mobile-builds.db');
export const qaResultsDb     = join(orbitDir, 'qa-results.db');
export const qaFlashHistoryPath = join(orbitDir, 'qa-flash-history.json');
export const memtraceValidationsPath = join(orbitDir, 'memtrace-validations.jsonl');
export const benchmarkCorpusStatePath = join(orbitDir, 'benchmark-corpus-contributions.json');
export const usageSharingStatePath = join(orbitDir, 'usage-sharing.json');
export const benchmarkDatasetsDir = join(orbitDir, 'benchmark-datasets');
export const serverPid       = join(orbitDir, 'orbit.pid');
export const lockSecretPath  = join(orbitDir, 'lock-secret');
export const orbitLog        = join(orbitDir, 'orbit.log');
export const wakeFlagPath    = join(orbitDir, 'wake.flag');
export const wakeLogPath     = join(orbitDir, 'wake.log');
export const driftDismissedPath          = join(orbitDir, 'drift-dismissed.json');
export const tasksPath                   = join(orbitDir, 'tasks.json');
// External MCP working-session registrations (#7179a). Holds handle digests,
// never handles, so a valid session can resume after an Orbit restart without
// the store itself being replayable as a credential.
export const mcpWorkingSessionsPath      = join(orbitDir, 'mcp-working-sessions.json');
// #7173 — the single open rebuild request per served bundle whose committed
// source no longer matches the bundle's recorded build identity. Content-keyed
// so every reconciler that notices the same drift converges on one record.
export const mobileRebuildRequestsPath   = join(orbitDir, 'bundle-rebuild-requests.json');
export const boardsDir                   = join(orbitDir, 'boards');
export const dailySumHighPath            = join(orbitDir, 'daily-sum-high.json');
export const presenceChecksPath          = join(orbitDir, 'presence-checks.jsonl');
export const semanticDiffsPath           = join(orbitDir, 'semantic-diffs.jsonl');
// #8581 — completed runs whose independent checks were skipped for lack of AI access.
export const aiChecksOffPath             = join(orbitDir, 'ai-checks-off.jsonl');
export const autoFixHistoryPath          = join(orbitDir, 'auto-fix-history.jsonl');
export const verificationTrimAuditPath   = join(orbitDir, 'audit-input-trim.md');
export const dismissedCrashesPath        = join(orbitDir, 'dismissed-crashes.json');
export const pipelineDismissedPath       = join(orbitDir, 'pipeline-dismissed.json');
// #2293a — file lock list: project-scoped paths/globs queued prompts must not modify.
export const fileLocksPath               = join(orbitDir, 'file-locks.json');
// Durable terminal denials for destructive MCP operations. This prevents cloud
// MCP clients from replaying a call that timed out or was explicitly rejected.
export const destructiveOpDenialsPath    = join(orbitDir, 'destructive-op-denials.json');
// #7219a — per-user Agent Session handoff preferences (handoffProtocol,
// handoffThresholdPct). Seeded from context/core/handoff-default.md; a project's own
// context/core/handoff-default.md still wins for that project's sessions, exactly as it
// already does for orbit_handoff's chat path — see src/agent-sessions/handoff-protocol-settings.js.
export const agentSessionsSettingsPath   = join(orbitDir, 'agent-sessions-settings.json');

// ── Completion-log conflict / dirty-tree exemption ───────────
// COMPLETION_LOG.md and COMPLETION_LOG.archive.md are append-only, high-churn
// log files written on nearly every prompt finalization. They are a recurring
// source of FALSE-POSITIVE git blocks: whitespace-only `git diff --check` hits,
// stash-pop collisions, and untracked/dirty-tree reports surfaced during
// coordinator worktree merges. Tonight (#4367) alone three independent code
// paths each paused or failed on these two files.
//
// Per explicit user decision: 100% git accuracy on THESE TWO FILES is NOT
// required. If a queue/coordinator/worktree operation would only conflict, fall
// slightly behind, or get swept into a later commit because of these files
// specifically, that is fully acceptable and must NEVER block, pause, or fail
// the operation. This exemption applies ONLY to these two filenames — no other
// file gets this treatment, and it must NEVER mask a genuine conflict in a
// non-exempt file (when any other file is also involved, the operation still
// blocks normally and the exempt files are simply dropped from consideration).
//
// Do NOT "simplify" this away. It is centralized here so every independent git
// gate imports the same list instead of re-deriving it; the recurring false
// positive is the whole reason it exists.
export const COMPLETION_LOG_AUTOCOMMIT_FILES = ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'];

export const QUEUE_CHURN_FILES = [
  'COMPLETION_LOG.md',
  'COMPLETION_LOG.archive.md',
  // Overwritten by scripts/verdict-integrity-scan.mjs on every integrity pass.
  // Keep this exact: ordinary audit reports are human-authored project work.
  'context/audits/verdict-integrity-latest.md',
  // Regenerated by scripts/generate-truth-surface-inventory.mjs on audit runs.
  // It is evidence output, not work an operator needs to commit before a queue run.
  'truth-surface-inventory.json',
  'AGENTS.md',
  'ORBIT.md',
  'CLAUDE.md',
  'CODEX.md',
  'GEMINI.md',
  'README.md',
  '.mcp.json',
  '.claude/settings.local.json',
  '.orbit/claude-code-mcp-managed.json',
];

export function normalizeRepoRelativePath(file) {
  return String(file || '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
}

export function isQueueChurnPath(file) {
  const normalized = normalizeRepoRelativePath(file);
  if (QUEUE_CHURN_FILES.includes(normalized)) return true;
  return /^\.orbit\/runs\/[^/]+\.result\.json$/i.test(normalized);
}

export function partitionQueueChurnPaths(files) {
  const list = Array.isArray(files) ? files : [];
  const churn = [];
  const nonChurn = [];
  for (const file of list) {
    if (isQueueChurnPath(file)) churn.push(file);
    else nonChurn.push(file);
  }
  return { churn, nonChurn, onlyChurn: list.length > 0 && nonChurn.length === 0 };
}

/**
 * True if `file` (a repo-relative path, any slash style, with or without a
 * leading directory) is one of the exempt completion-log files. Matches on the
 * basename so worktree-prefixed or subdir-relative paths still resolve.
 * @param {string} file
 * @returns {boolean}
 */
export function isCompletionLogExemptFile(file) {
  const normalized = String(file || '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return COMPLETION_LOG_AUTOCOMMIT_FILES.includes(base);
}

/**
 * Partition a list of conflict/dirty/blocking files into exempt vs non-exempt.
 * `onlyExempt` is true ONLY when at least one file is present and every file is
 * an exempt completion-log file — meaning the caller may safely auto-resolve /
 * proceed. If any non-exempt file is present, the caller must still block for
 * the real conflict; exempt files are returned separately so they can be
 * dropped from consideration without masking the genuine conflict.
 * @param {string[]} files
 * @returns {{ exempt: string[], nonExempt: string[], onlyExempt: boolean }}
 */
export function partitionCompletionLogExemptFiles(files) {
  const list = Array.isArray(files) ? files : [];
  const exempt = [];
  const nonExempt = [];
  for (const file of list) {
    if (isCompletionLogExemptFile(file)) exempt.push(file);
    else nonExempt.push(file);
  }
  return { exempt, nonExempt, onlyExempt: list.length > 0 && nonExempt.length === 0 };
}

// ── Local services ───────────────────────────────────────────
// Capture proxy default listen port. startCaptureProxy() probes upward from
// this value if the preferred port is unavailable.
export const captureProxyPort = 4857;

// ── Directories ─────────────────────────────────────────────
export const globalContextDir = join(orbitDir, 'global');
export const locksDir         = join(orbitDir, 'locks');
export const devServersStateDir = join(orbitDir, 'dev-servers');
export const logsDir          = process.env.ORBIT_LOG_DIR || join(orbitDir, 'logs');
export const promptLogsDir    = join(logsDir, 'prompts');
// Durable, bounded repository starting-state artifacts. These are deliberately
// outside prompt-log retention: active root/fallback lineages must never lose
// their ownership baseline during ordinary log cleanup.
export const repositorySnapshotsDir = join(orbitDir, 'run-artifacts', 'repository-snapshots');
export const protectedRunsDir = join(orbitDir, 'run-artifacts', 'protected-runs');
// #7495 — durable copies of raw-mode benchmark model-response.raw bytes.
// Disposable per-run worktrees are cleaned immediately; this category keeps
// the exact UTF-8 payload for later re-scoring / debugging. Bounded by
// cleanupDurableRawResponses (age + total size, never active keys).
export const benchmarkRawResponsesDir = join(orbitDir, 'run-artifacts', 'benchmark-raw-responses');
// #5059 — per-lineage anti-bypass ledger. The consecutive-blocked /
// identical-contamination cap lives at the ROOT QUEUE LINEAGE (not the per-attempt
// token) so a fallback/relaunch with a fresh token cannot reset the cap. Kept
// beside protected-runs but keyed by lineageId, not tokenId.
export const protectedLineageDir = join(orbitDir, 'run-artifacts', 'protected-lineages');
export const protectedHooksDir = join(orbitDir, 'run-artifacts', 'hooks');
export const quarantinedCommitsDir = join(orbitDir, 'run-artifacts', 'quarantined-commits');
export const buildNumbersDir  = join(orbitDir, 'build-numbers');
export const buildTmpDir      = join(orbitDir, 'tmp');
// Per-run agent exit markers (and the oversized-prompt spill fallback).
// These MUST NOT live in the OS temp root. A chokidar watcher is bound to each
// exit marker, and chokidar re-lists the ENTIRE containing directory on every
// filesystem event it receives. A real user's %TEMP% holds ~18k constantly
// churning files, so each throttled re-list allocated a complete directory
// listing that stayed retained in FSWatcher._streams — a heap snapshot showed
// 422 retained listings ≈ 600MB, which is the V8 OOM that crash-looped the
// server roughly every 75 minutes under three concurrent agents. A private,
// near-empty directory makes those re-lists free. Do NOT move this back to
// tmpdir().
export const runMarkersDir    = join(orbitDir, 'run-markers');
export const journeyLogPath   = join(logsDir, 'journey.log');
export const coordinatorLog   = join(logsDir, 'coordinator.log');
export const memoryDir        = join(orbitDir, 'memory');
export const chatsDir         = join(orbitDir, 'chats');
export const screenshotsDir   = join(orbitDir, 'screenshots');
export const screenshotThumbsDir = join(screenshotsDir, 'thumbs');

// ── Capture paths ─────────────────────────────────────────────
// Used by the Orbit Mobile server-side capture API.
// Capture ID format: cap_{timestamp}_{4hex}  e.g. cap_1703123456789_a3f2
export const capturesDir      = join(orbitDir, 'captures');
export const captureThumbsDir = join(capturesDir, 'thumbs');

/**
 * Returns the full path to the _unsorted/ subdirectory within capturesDir.
 * The actual name is config-driven (capture.unsortedDir), default '_unsorted'.
 * @param {string} [unsortedDirName='_unsorted']
 * @returns {string}
 */
export function captureUnsortedDir(unsortedDirName = '_unsorted') {
  return join(capturesDir, unsortedDirName);
}

/**
 * Returns the full path to a capture's stored image file.
 * @param {string} captureId
 * @param {string} [ext='jpg']
 * @returns {string}
 */
export function capturePath(captureId, ext = 'jpg') {
  return join(capturesDir, `${captureId}.${ext}`);
}

/**
 * Returns the full path to a capture's 200px JPEG thumbnail.
 * @param {string} captureId
 * @returns {string}
 */
export function captureThumbPath(captureId) {
  return join(captureThumbsDir, `${captureId}.jpg`);
}

/**
 * Returns the full path to a capture's JSON metadata file.
 * @param {string} captureId
 * @returns {string}
 */
export function captureMetaPath(captureId) {
  return join(capturesDir, `${captureId}.json`);
}

// ── Directory creation ──────────────────────────────────────

/**
 * Ensure all Orbit directories exist. Call once at startup.
 * Only creates directory paths — never touches files.
 * Synchronous (mkdirSync with recursive: true).
 */
export function ensureOrbitDirs() {
  mkdirSync(orbitDir,        { recursive: true });
  mkdirSync(globalContextDir, { recursive: true });
  mkdirSync(locksDir,         { recursive: true });
  mkdirSync(devServersStateDir, { recursive: true });
  mkdirSync(logsDir,          { recursive: true });
  mkdirSync(promptLogsDir,    { recursive: true });
  mkdirSync(repositorySnapshotsDir, { recursive: true });
  mkdirSync(protectedRunsDir, { recursive: true });
  mkdirSync(benchmarkRawResponsesDir, { recursive: true });
  mkdirSync(protectedLineageDir, { recursive: true });
  mkdirSync(protectedHooksDir, { recursive: true });
  mkdirSync(quarantinedCommitsDir, { recursive: true });
  mkdirSync(memoryDir,        { recursive: true });
  mkdirSync(chatsDir,         { recursive: true });
  mkdirSync(screenshotsDir,   { recursive: true });
  mkdirSync(screenshotThumbsDir, { recursive: true });
  mkdirSync(capturesDir,      { recursive: true });
  mkdirSync(boardsDir,        { recursive: true });
  mkdirSync(captureThumbsDir, { recursive: true });
  mkdirSync(buildNumbersDir,  { recursive: true });
  mkdirSync(buildTmpDir,      { recursive: true });
  mkdirSync(runMarkersDir,    { recursive: true });
}

/**
 * Ensure the private run-marker directory exists and return it.
 * Called immediately before every marker/spill write because the shell wrapper
 * that writes the marker cannot create its own parent directory, and a missing
 * directory silently breaks agent completion detection.
 */
export function ensureRunMarkersDir() {
  mkdirSync(runMarkersDir, { recursive: true });
  return runMarkersDir;
}
