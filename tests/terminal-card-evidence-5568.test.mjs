import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  cleanTerminalLogTail,
  isTerminalTuiChromeLine,
  resolveTerminalCardEvidence,
  sanitizeTerminalReasonForCard,
  TERMINAL_LOG_TAIL_BYTES,
} from '../src/terminal-card-evidence.js';
import { failedReason } from '../src/terminal-reason.js';
import { attachResultProcessEvidence, computeFinalVerdict } from '../src/queue-finalization.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = (...parts) => join(here, 'fixtures', ...parts);

test('result.json completion report outranks a shredded log and preserves SUMMARY + NOTES', async () => {
  const resultFile = JSON.parse(await readFile(fixturePath('terminal-card-evidence-5568.result.json'), 'utf8'));
  const shreddedLog = await readFile(fixturePath('terminal-card-evidence-5568.clean.txt'), 'utf8');
  const resolved = resolveTerminalCardEvidence({
    resultFile,
    reportStatus: 'Failed',
    reportSummary: 'lower-priority database summary',
    terminalReason: {
      state: 'FAILED',
      headline: 'Failed: Run /review on my current changes',
      evidence: { logTail: shreddedLog, exitCode: 1 },
    },
    logText: shreddedLog,
  });

  assert.equal(resolved.summarySource, 'agent');
  assert.equal(resolved.verdictEvidenceSource, 'result-file-completion-report');
  assert.equal(resolved.agentReport.status, 'Partial');
  assert.equal(resolved.agentReport.summary, 'Implemented the evidence-first failure card and preserved the unfinished work.');
  assert.equal(resolved.agentReport.notes, 'The protected commit guard rejected the commit; the edits remain safe in the worktree.');
  assert.doesNotMatch(JSON.stringify(resolved), /Run \/review/i);
  const sanitizedReason = sanitizeTerminalReasonForCard({
    state: 'FAILED',
    headline: 'Failed: Run /review on my current changes',
    evidence: { logTail: shreddedLog, exitCode: 1 },
    previousReason: {
      state: 'FAILED',
      headline: 'Failed: [03:18:15] › Run /review on my current changes',
      evidence: { logTail: shreddedLog },
    },
    sessionDiagnostics: {
      state: 'FAILED',
      headline: '› Run /review on my current changes',
      evidence: { logTail: shreddedLog },
    },
  }, resolved.headline, resolved.logExcerpt);
  assert.doesNotMatch(JSON.stringify(sanitizedReason), /Run \/review/i);
});

test('TUI chrome blacklist rejects prompts, boxes, tips, usage banners, and model banners', () => {
  for (const line of [
    '› Run /review on my current changes',
    '╭──────────────╮',
    'Tip: use /review',
    'You have 42 usage limit remaining',
    'gpt-5.6-codex high · workspace',
    'OpenAI Codex',
  ]) {
    assert.equal(isTerminalTuiChromeLine(line), true, line);
  }
  assert.equal(isTerminalTuiChromeLine('ERROR: commit guard rejected the commit'), false);
});

test('failed terminal evidence stores the final 8KB of the cleaned log', () => {
  const firstSlice = `FIRST-SLICE-NOISE\n${'x'.repeat(TERMINAL_LOG_TAIL_BYTES)}`;
  const finalSlice = `FINAL-SLICE-EVIDENCE\n${'y'.repeat(TERMINAL_LOG_TAIL_BYTES - 64)}\nERROR: final guard failure`;
  const reason = failedReason({
    logTail: `${firstSlice}\n› Run /review on my current changes\n${finalSlice}`,
    exitCode: 1,
  });

  assert.ok(Buffer.byteLength(reason.evidence.logTail, 'utf8') <= TERMINAL_LOG_TAIL_BYTES);
  assert.doesNotMatch(reason.evidence.logTail, /FIRST-SLICE-NOISE/);
  assert.doesNotMatch(reason.evidence.logTail, /Run \/review/);
  assert.match(reason.evidence.logTail, /ERROR: final guard failure$/);
  assert.match(reason.headline, /ERROR: final guard failure/);
  assert.equal(cleanTerminalLogTail(reason.evidence.logTail), reason.evidence.logTail);
});

test('every terminal card state removes ANSI escape bytes, and parked evidence is lifecycle copy', () => {
  const ansiLog = '\x1b[31mERROR: delayed evidence\x1b[0m\nplain diagnostic';
  for (const [state, status] of [
    ['SHIPPED', 'Shipped'],
    ['FAILED', 'Failed'],
    ['WORK_NOT_COMMITTED', 'Partial'],
    ['EVIDENCE_INCOMPLETE', 'Evidence Incomplete'],
    ['EVIDENCE_CONFLICT', 'Evidence Conflict'],
  ]) {
    const resolved = resolveTerminalCardEvidence({
      reportStatus: status,
      terminalReason: { state, headline: `${status}: diagnostic`, evidence: { logTail: ansiLog } },
      logText: ansiLog,
    });
    assert.doesNotMatch(JSON.stringify(resolved), /\x1b/);
    if (state === 'EVIDENCE_INCOMPLETE') {
      assert.match(resolved.headline, /still collecting evidence/i);
      assert.equal(resolved.logExcerpt, null);
    }
  }
});

test('agent-reported Partial is not escalated to Failed by exit code alone', async () => {
  const resultFile = JSON.parse(await readFile(fixturePath('terminal-card-evidence-5568.result.json'), 'utf8'));
  const verdict = await computeFinalVerdict({
    result: resultFile,
    prompt: {
      number: '5568',
      status: 'running',
      content: '[Orbit] Prompt #5568 — evidence priority',
      expectsCommit: true,
      expectedOutcome: 'commit',
    },
  });

  assert.equal(verdict.status, 'partial');
  assert.ok(verdict.reasons.includes('agent-reported-partial'));
});

test('an attributed commit plus process failure is Partial when no agent report exists', async () => {
  const verdict = await computeFinalVerdict({
    result: {
      exitCode: 1,
      commits: [{
        hash: 'abcdef1234567890',
        message: '[Orbit] Prompt #5568 — evidence priority',
        committedAt: '2026-07-20T12:01:00Z',
        files: ['src/example.js'],
      }],
      expectsCommit: true,
    },
    prompt: {
      number: '5568',
      status: 'running',
      content: '[Orbit] Prompt #5568 — evidence priority',
      expectsCommit: true,
      expectedOutcome: 'commit',
      startedAt: '2026-07-20T12:00:00Z',
    },
    isCommitReachable: () => true,
  });

  assert.equal(verdict.status, 'partial');
  assert.ok(verdict.reasons.includes('attributed-commit-with-process-failure'));
});

test('result-file exit code and signal backfill terminal reason evidence', () => {
  const reason = attachResultProcessEvidence(
    { state: 'WORK_NOT_COMMITTED', headline: 'Partial', evidence: { exitCode: null } },
    { exitCode: 1, signal: 'SIGTERM' },
  );
  assert.equal(reason.evidence.exitCode, 1);
  assert.equal(reason.evidence.signal, 'SIGTERM');
  assert.equal(reason.evidence.processEvidenceSource, 'result-file');
});

test('desktop and actual orbit-mobile PWA cards render report provenance and verdict reason', async () => {
  const projectRoot = join(here, '..');
  const [dashboard, pipeline, projectDetail, mobileEvidence] = await Promise.all([
    readFile(join(projectRoot, 'src', 'dashboard.html'), 'utf8'),
    readFile(join(projectRoot, 'orbit-mobile', 'src', 'components', 'Pipeline.tsx'), 'utf8'),
    readFile(join(projectRoot, 'orbit-mobile', 'src', 'components', 'ProjectDetail.tsx'), 'utf8'),
    readFile(join(projectRoot, 'orbit-mobile', 'src', 'components', 'mobile', 'CompletionEvidence.tsx'), 'utf8'),
  ]);

  // The desktop half of this assertion is deliberately gone. #5568's card gave
  // partial/failed rows a raw SUMMARY / NOTES / "Why this verdict" block and
  // suppressed the standard notes paragraph to make room. Nothing bounds
  // report_summary, so BLC #1130's 18,428-character report rendered in full in
  // the collapsed card. Desktop cards now use one always-truncated layout; the
  // evidence-selection logic this file mostly covers is untouched, and the
  // mobile PWA still renders the provenance block, which is what the remaining
  // assertions check.
  assert.doesNotMatch(dashboard, /_terminalAgentReportHtml/);
  assert.match(pipeline, /CompletionEvidence/);
  assert.match(pipeline, /data-orbit-run-branch-conflict/);
  assert.match(projectDetail, /CompletionEvidence/);
  assert.match(mobileEvidence, /SUMMARY:/);
  assert.match(mobileEvidence, /NOTES:/);
  assert.match(mobileEvidence, /data-summary-source/);
});
