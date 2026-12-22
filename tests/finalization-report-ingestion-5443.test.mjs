// Report ingestion + chore-commit rejection + error-hygiene, replayed against the
// frozen q9509/q9519 canary. Pure (no server import).
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {
  isChoreCompletionLogCommit,
  parseCompletionReportText,
  recoverStructuredReport,
  buildReportIngestion,
  sanitizeTerminalError,
} from '../src/completion-report-ingestion.js';
import { findRetryCommit, inspectRetryRecoveryWork } from '../src/retry-recovery.js';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/finalization/orbit-5415-canary.json', import.meta.url)));
const implSubject = fx.commits.implementation.subject;   // "[Orbit] Prompt #5415 — …"
const implHash = fx.commits.implementation.hash;         // 564909ad…
const choreSubject = fx.commits.chore.subject;           // "chore: completion log for prompt #5415 [orbit-auto]"
const choreHash = fx.commits.chore.hash;                 // 7c87f101…

// A commit-subject lookup a real caller would build from `git show -s`.
const subjectByHash = { [implHash]: implSubject, [choreHash]: choreSubject };
const isChoreCommit = (hash) => isChoreCompletionLogCommit(subjectByHash[String(hash).toLowerCase()]);

test('STEP 3: chore/orbit-auto commit is recognized; implementation commit is not', () => {
  assert.equal(isChoreCompletionLogCommit(choreSubject), true);
  assert.equal(isChoreCompletionLogCommit('chore: completion log for prompt #projection-reconcile [orbit-auto]'), true);
  assert.equal(isChoreCompletionLogCommit(implSubject), false);
  assert.equal(isChoreCompletionLogCommit('[Orbit] Prompt #5447 — anything'), false);
  assert.equal(isChoreCompletionLogCommit(''), false);
});

test('STEP 1: q9509 report recovers from the durable log tail (Shipped, 564909ad)', async () => {
  const report = await recoverStructuredReport({ logTailText: fx.agentReport.rawBlock });
  assert.ok(report, 'a report must be recovered from the log tail');
  assert.equal(report.status, 'Shipped');
  assert.equal(report.commit, '564909ad');
  assert.match(report.summary, /provider-key aliases/i);
});

test('STEP 1: PTY final-report (#5440 shape) is preferred over the log tail', async () => {
  const ptyReport = { status: 'Shipped', commit: '564909ad', summary: 'from pty' };
  const report = await recoverStructuredReport({ ptyReport, logTailText: 'irrelevant' });
  assert.equal(report.summary, 'from pty');
  assert.equal(report.commit, '564909ad');
});

test('STEP 1: q9509 ingests as agent_report-rank Shipped with 564909ad attributed', async () => {
  const report = await recoverStructuredReport({ logTailText: fx.agentReport.rawBlock });
  const ing = buildReportIngestion({ report, isChoreCommit });
  assert.equal(ing.ingested, true);
  assert.equal(ing.source, 'agent_report');
  assert.equal(ing.status, 'completed');
  assert.equal(ing.verdict.verdictLabel, 'Shipped');
  assert.equal(ing.attributedCommit, '564909ad');
  assert.equal(ing.choreRejected, false);

  // Sanity: the frozen live twin q9519 is the wrong Shipped-via-inferred this targets.
  assert.equal(fx.q9519.queueRow.verdict_source, 'inferred');
});

test('classifier is reachable ONLY when no report was recovered', async () => {
  assert.equal(await recoverStructuredReport({}), null);
  assert.equal(await recoverStructuredReport({ logTailText: 'no report here, just logs' }), null);
  assert.equal(buildReportIngestion({ report: null }).ingested, false);
});

test('STEP 3: q9519 replay — a chore commit cannot become recovery evidence', () => {
  // The "work already present — recover, don't re-run" short-circuit accepts a commit
  // as evidence. Model its acceptance predicate and prove the chore commit is refused
  // while a real implementation commit is accepted.
  const acceptCommitAsRecoveryEvidence = (hash) => !isChoreCommit(hash);
  assert.equal(acceptCommitAsRecoveryEvidence(choreHash), false, 'chore commit must be refused');
  assert.equal(acceptCommitAsRecoveryEvidence(implHash), true, 'implementation commit is valid evidence');

  // And if a report somehow carried the chore hash, ingestion keeps the report but
  // refuses to ATTRIBUTE the chore commit (no false ownership).
  const ing = buildReportIngestion({ report: { status: 'Shipped', commit: choreHash }, isChoreCommit });
  assert.equal(ing.attributedCommit, null);
  assert.equal(ing.choreRejected, true);
});

test('STEP 2: the #5415 entry the watcher must ingest lives in COMPLETION_LOG.archive.md', () => {
  assert.equal(fx.archiveLogEntry.file, 'COMPLETION_LOG.archive.md');
  assert.match(fx.archiveLogEntry.text, /PROMPT\s*#?5415/i);
});

test('STEP 4: TUI/PTY chrome and report echo never become error text', () => {
  // Real ANSI status-line chrome (the exact q9509 leak) → NULL.
  const ansiChrome = '[1m\r\n›[22m [2mRun /review on my current changes[22m';
  assert.equal(sanitizeTerminalError(ansiChrome, { isFailure: false }), null);
  assert.equal(sanitizeTerminalError(ansiChrome, { isFailure: true }), null, 'chrome is chrome even on failure');
  // Report/summary echo → NULL.
  assert.equal(sanitizeTerminalError(fx.agentReport.parsed.summary, { reportText: fx.agentReport.parsed.summary, isFailure: true }), null);
  // A successful run with a noisy PTY tail → NULL (not a failure).
  assert.equal(sanitizeTerminalError('some noisy output', { isFailure: false }), null);
  // A genuine failure with real evidence → preserved.
  const realErr = sanitizeTerminalError('Error: ENOENT: no such file or directory, open \'x\'', { isFailure: true });
  assert.match(realErr, /ENOENT/);
});

test('STEP 3 wired: findRetryCommit refuses a chore commit, keeps scanning for a real one', () => {
  const row = { authoritative_prompt_number: '5415', initial_head: 'a'.repeat(40) };
  // Only a chore completion-log commit is present (the exact q9519 timeline).
  const choreOnly = (_cwd, args) => args[0] === 'log'
    ? { ok: true, stdout: `${choreHash}\x1fchore: completion log for prompt #5415 [orbit-auto]`, stderr: '' }
    : { ok: true, stdout: '', stderr: '' };
  assert.equal(findRetryCommit({ projectRoot: '/x', row, runGit: choreOnly }), null,
    'a chore commit must never be accepted as retry-recovery evidence');
  assert.equal(inspectRetryRecoveryWork({ projectRoot: '/x', row, runGit: choreOnly }).action, 'execute',
    'with only a chore commit, recovery must fall through to execute — not fabricate Shipped');

  // A real implementation commit IS valid recovery evidence.
  const realCommit = (_cwd, args) => args[0] === 'log'
    ? { ok: true, stdout: `${implHash}\x1f[Orbit] Prompt #5415 — Canonical provider vault key aliases`, stderr: '' }
    : { ok: true, stdout: '', stderr: '' };
  const found = findRetryCommit({ projectRoot: '/x', row, runGit: realCommit });
  assert.equal(found?.hash, implHash);

  // Chore first, real second → the real commit is still recovered (chore skipped).
  const mixed = (_cwd, args) => args[0] === 'log'
    ? { ok: true, stdout: `${choreHash}\x1fchore: completion log for prompt #5415 [orbit-auto]\n${implHash}\x1f[Orbit] Prompt #5415 — Canonical provider vault key aliases`, stderr: '' }
    : { ok: true, stdout: '', stderr: '' };
  assert.equal(findRetryCommit({ projectRoot: '/x', row, runGit: mixed })?.hash, implHash);
});

test('parseCompletionReportText ignores interleaved chrome and needs a report marker', () => {
  assert.equal(parseCompletionReportText('just logs, no report'), null);
  const p = parseCompletionReportText('<completion_report>\nRun /review on my current changes\nSTATUS: Shipped\nCOMMIT: abc1234\n</completion_report>');
  assert.equal(p.status, 'Shipped');
  assert.equal(p.commit, 'abc1234');
});
