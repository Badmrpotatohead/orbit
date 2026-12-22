// Shared fixture for the #7187 completion-decision convergence suites (#7961).
//
// A real repository whose canonical branch is `main`, published to a real
// bare origin, with a local checkout deliberately left behind the remote,
// plus a real temporary Orbit database. Each importing test file is its own
// process and so builds its own copy. Split out when the #7946 collector
// cases moved to their own file: together the file overran the 240s
// per-file budget on a loaded machine.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { git as sanitizedGit } from './git.mjs';

export const testDir = join(tmpdir(), `orbit-7187-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
// A throwaway fixture repository must never run this repository's own hooks.
export const noHooks = join(testDir, 'no-hooks');
mkdirSync(noHooks, { recursive: true });

export function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

// ── A real repository whose canonical branch is `main`, published to a real
//    bare origin, with a LOCAL checkout deliberately left behind the remote —
//    the exact 2026-09-05 cadenze-api topology.
export const origin = join(testDir, 'origin.git');
export const seed = join(testDir, 'seed');
export const checkout = join(testDir, 'checkout');
mkdirSync(seed, { recursive: true });
git(testDir, ['init', '--bare', '-b', 'main', origin]);
git(seed, ['init', '-b', 'main']);
git(seed, ['config', 'user.name', 'Orbit Test']);
git(seed, ['config', 'user.email', 'orbit@example.test']);
git(seed, ['config', 'core.hooksPath', '.git/no-hooks']);
writeFileSync(join(seed, 'base.txt'), 'base\n');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] base']);
git(seed, ['remote', 'add', 'origin', origin]);
git(seed, ['push', '-u', 'origin', 'main']);
git(testDir, ['clone', '-b', 'main', origin, checkout]);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
git(checkout, ['config', 'core.hooksPath', '.git/no-hooks']);
export const baselineCommit = git(checkout, ['rev-parse', 'HEAD']);

// The delivered, published implementation commit. It is pushed to origin/main
// but the local checkout is never fast-forwarded, so checkout HEAD cannot see it.
writeFileSync(join(seed, 'delivered.txt'), 'delivered\n');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] Prompt #7187 — delivered implementation']);
export const publishedCommit = git(seed, ['rev-parse', 'HEAD']);
git(seed, ['push', 'origin', 'main']);

// A local-only commit that never reaches origin.
writeFileSync(join(checkout, 'local-only.txt'), 'local\n');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-m', '[Fixture] Prompt #7188 — local only']);
export const localOnlyCommit = git(checkout, ['rev-parse', 'HEAD']);

export const projects = {
  fixture: {
    path: checkout,
    // The reconciliation case: gitPublish.branch is the ONLY configured branch.
    gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'main' },
  },
  fixtureCommitOnly: {
    path: checkout,
    gitPublish: { mode: 'commit-only', remote: 'origin', branch: 'main' },
  },
};
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: { fixture: projects.fixture },
}));
process.env.ORBIT_CONFIG_DIR = testDir;

export const queue = await import('../../src/queue.js');
await queue.initQueue();
export const db = queue.getDb();

export const {
  resolvePublicationDestination,
} = await import('../../src/completion-publication-destination.js');
export const {
  EVIDENCE_KEYS,
  FACT_STATUS,
  submitCompletionFact,
  beginEvidenceObservation,
  readCurrentFact,
  listFactHistory,
  readEvidenceRetry,
  countScheduledEvidenceRetries,
  scheduleEvidenceRetry,
} = await import('../../src/completion-fact-ledger.js');
export const {
  settleCompletionDecision,
  deriveCompletionDecision,
  completionDecisionProjection,
  DECISION_STATES,
  settleCompletionDecisionWithGitEvidence,
  runCompletionEvidenceRetries,
} = await import('../../src/completion-decision.js');
export const { scanCommitAttribution, resolveCommitAttributionLaunchBoundary } = await import('../../src/commit-attribution-reverification.js');
export const { inspectAttributedReachableCommit } = await import('../../src/mechanical-stall-healer.js');
export const { shouldRecheckTerminalRow } = await import('../../src/completion-verdict-reconcile.js');
export const { statusForTerminalState, pillKindForTerminalState } = await import('../../src/terminal-reason.js');
export const { runGitTaskInWorker } = await import('../../src/git-executor.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

export let nextRowId = 900_000;
export function insertRow({
  promptNumber = null,
  commit = null,
  status = 'evidence_incomplete',
  verdict = 'evidence_incomplete',
  terminalReason = null,
  launchAttemptId = 'attempt-1',
} = {}) {
  const id = ++nextRowId;
  // Prompt numbers are unique per project in the real schema; derive one per row.
  const number = promptNumber || String(7187000 + (id - 900_000));
  db.prepare(`
    INSERT INTO prompts (id, project, content, status, prompt_number, authoritative_prompt_number,
                         started_at, created_at, initial_head, commit_verified_hash, verdict,
                         verdict_source, report_status, terminal_reason, launch_attempt_id,
                         expected_outcome, metadata, verdict_write_seq)
    VALUES (?, 'fixture', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'commit', '{}', 0)
  `).run(
    id,
    `[Orbit] Prompt #${number} — fixture row`,
    status,
    number,
    number,
    '2026-09-05T00:00:00.000Z',
    '2026-09-05T00:00:00.000Z',
    baselineCommit,
    commit,
    verdict,
    terminalReason ? JSON.stringify(terminalReason) : null,
    launchAttemptId,
  );
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

export const authoritativeWrites = [];

export function authoritativeWriter(id, verdict, options) {
  authoritativeWrites.push({ id, verdict, source: options.source });
  return queue.applyCanonicalVerdict(id, { ...options, verdict });
}

export function fact(evidenceKey, status, extra = {}) {
  return { evidenceKey, status, collector: 'test-collector', ...extra };
}
