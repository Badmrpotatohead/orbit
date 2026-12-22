import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseCompletionReport } from '../src/completion-log.js';
import { parseCompletionReportText } from '../src/completion-report-ingestion.js';
import { evaluatePromptVerification } from '../src/completion-report-integrity.js';
import {
  isVerificationEvidenceRepairCandidate,
  repairVerificationEvidenceFromDurableLog,
} from '../src/completion-report-verification-repair.js';

const logText = readFileSync(new URL('./fixtures/completion-report-codex-timestamped-6433.txt', import.meta.url), 'utf8');
const prompt = `[Orbit] Prompt #6433 — fixture

## Verification
${Array.from({ length: 13 }, (_, index) => `${index + 1}. check ${index + 1}`).join('\n')}

## FAILURE CONDITIONS
- none`;

test('timestamped Codex durable ingestion delegates to the canonical parser', () => {
  const ingested = parseCompletionReportText(logText);
  const canonical = parseCompletionReport(logText);
  assert.equal(ingested.verification.split('\n').length, 13);
  assert.equal(ingested.verification.includes('› Implement'), false);
  assert.equal(canonical.report.VERIFICATION.split('\n').length, 13);

  const evaluation = evaluatePromptVerification({ promptText: prompt, report: ingested, rawReport: ingested.verification });
  assert.equal(evaluation.items.filter(item => item.answered).length, 13);
  assert.equal(evaluation.items.filter(item => item.status === 'pass').length, 7);
  assert.equal(evaluation.items.filter(item => item.status === 'not-run').length, 6);
  assert.equal(evaluation.missing.length, 0);
});

test('durable-log verification repair is evidence-only, idempotent, and skips absent logs', () => {
  const row = {
    id: 6433,
    content: prompt,
    log_path: 'C:/durable/q6433.log',
    report_seen_at: '2026-08-16T00:00:00.000Z',
    report_status: 'Shipped',
    status: 'completed',
    verdict: 'shipped',
    reported_commit_hash: 'abcdef12',
    commit_verified_hash: 'abcdef12',
    terminal_reason: JSON.stringify({
      state: 'SHIPPED',
      headline: 'Shipped',
      evidence: {
        verificationState: 'verification_unreported',
        verificationParseDiagnostic: '(no verification report content)',
        verificationChecklist: [],
      },
    }),
  };
  assert.equal(isVerificationEvidenceRepairCandidate(row), true);
  assert.equal(repairVerificationEvidenceFromDurableLog(row, ''), null, 'missing/unreadable logs are skipped');

  const repaired = repairVerificationEvidenceFromDurableLog(row, logText);
  assert.ok(repaired);
  assert.equal(repaired.state, 'SHIPPED');
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
  assert.equal(row.reported_commit_hash, 'abcdef12');
  assert.equal(repaired.evidence.verificationChecklist.filter(item => item.answered).length, 13);
  assert.equal(repaired.evidence.verificationState, 'verification_reported');

  const repairedRow = { ...row, terminal_reason: JSON.stringify(repaired) };
  assert.equal(repairVerificationEvidenceFromDurableLog(repairedRow, logText), null, 'the next reconciliation is a no-op');
});
