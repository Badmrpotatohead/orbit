// q9591/#5447 canary: git-finalize run-window scan + report ingestion contract +
// template-leak rejection + error hygiene. Pure (no server import). Replays the
// frozen evidence: impl commit 6c6b841f sits below chore commits; the clean channel
// held only a template leak.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { firstImplementationCommitForPrompt } from '../src/retry-recovery.js';
import {
  ingestReportBeforeClassification,
  recoverStructuredReport,
  parseCompletionReportText,
  sanitizeTerminalError,
} from '../src/completion-report-ingestion.js';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/finalization/orbit-5447-canary.json', import.meta.url)));
const IMPL = '6c6b841f31caeacab5bd70d1df58a290db69f64c';

test('STEP 2: run-window scan finds the impl commit under chore commits (q9591)', () => {
  // The frozen window is [chore 50d5707c, chore 7403d53a, impl 6c6b841f #5447, chore 28b52701].
  const found = firstImplementationCommitForPrompt(fx.git.window, '5447');
  assert.ok(found, 'must find an implementation commit in the window');
  assert.equal(found.hash, IMPL);
  assert.equal(fx.git.window[0].subject.startsWith('chore:'), true, 'HEAD of window is a chore (the myopia trap)');
});

test('STEP 2: chore-only window yields no implementation commit', () => {
  const choreOnly = fx.git.window.filter(c => /^chore:/.test(c.subject));
  assert.equal(firstImplementationCommitForPrompt(choreOnly, '5447'), null);
});

test('STEP 2: latest-commit-only matching would miss it (regression demonstration)', () => {
  const latest = fx.git.window[0];                       // the chore at HEAD
  assert.equal(/#5447\b/.test(latest.subject), false, 'latest commit does not carry #5447 — the old check gave up here');
  assert.equal(firstImplementationCommitForPrompt(fx.git.window, '5447').hash, IMPL, 'the window scan recovers it');
});

test('STEP 2: scan is bounded by cap', () => {
  const many = [
    ...Array.from({ length: 60 }, (_, i) => ({ hash: `${'a'.repeat(39)}${i % 10}`, subject: 'chore: completion log for prompt #x [orbit-auto]' })),
    { hash: IMPL, subject: '[Orbit] Prompt #5447 — impl' },
  ];
  assert.equal(firstImplementationCommitForPrompt(many, '5447', { cap: 50 }), null, 'impl beyond the cap is not scanned');
  assert.ok(firstImplementationCommitForPrompt(many, '5447', { cap: 100 }));
});

test('STEP 1: a recovered report ingests as agent_report and skips the classifier', async () => {
  const calls = [];
  const applyAgentReportVerdict = (row, decision) => calls.push({ row, decision });
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 },
    route: 'normal-exit',
    // #5440 parser wrapper shape for a real trusted report.
    ptyReport: { found: true, trusted: true, templateLeak: false, report: { STATUS: 'Shipped', COMMIT: '6c6b841f', SUMMARY: 'Preserve typed project settings' } },
    applyAgentReportVerdict,
    lookupCommitSubject: () => '[Orbit] Prompt #5447 — Preserve typed project settings',
  });
  assert.equal(res.ingested, true);
  assert.equal(res.skipClassifier, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.attributedCommit, '6c6b841f');
  assert.equal(calls.length, 1, 'the agent_report verdict was persisted through the gate');
});

test('STEP 1: report ABSENT → classifier is reachable (genuine failures still fail)', async () => {
  const res = await ingestReportBeforeClassification({ row: { id: 9526 }, route: 'normal-exit', logTailText: 'no report, just an error trace' });
  assert.equal(res.ingested, false);
  assert.equal(res.skipClassifier, undefined);   // route runs the classifier
});

test('STEP 1/parser: a TEMPLATE LEAK is never ingested (q9591 clean channel)', async () => {
  // The frozen clean-channel block is the template example (COMMIT 8a4b2c1d).
  assert.equal(parseCompletionReportText(fx.agentReport.templateLeakBlock), null);
  // Same via the #5440 wrapper flag.
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 }, route: 'normal-exit',
    ptyReport: { found: true, trusted: false, templateLeak: true, report: { STATUS: 'Shipped', COMMIT: '8a4b2c1d' } },
    applyAgentReportVerdict: () => { throw new Error('must not persist a template leak'); },
  });
  assert.equal(res.ingested, false);
  assert.notEqual(res.skipClassifier, true);
});

test('STEP 1: persistence failure skips the classifier (no wrong verdict over a success)', async () => {
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 }, route: 'stall-watchdog',
    ptyReport: { found: true, trusted: true, report: { STATUS: 'Shipped', COMMIT: '6c6b841f' } },
    applyAgentReportVerdict: () => { throw new Error('db locked'); },
  });
  assert.equal(res.ingested, false);
  assert.equal(res.skipClassifier, true);
  assert.equal(res.reason, 'persist-failed');
});

test('STEP 3: error hygiene — the run reported Shipped, so error stays NULL', () => {
  assert.equal(sanitizeTerminalError(fx.agentReport.finalScreenEvidence.join('\n'), { isFailure: false }), null);
  assert.equal(sanitizeTerminalError('  ', { isFailure: true }), null);
});
