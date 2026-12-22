import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyPromptVerificationVerdictGate,
  completionReportIntegrity,
  evaluatePromptVerification,
  normalizePreContractVerificationTerminalReason,
  VERIFICATION_CONTRACT_EFFECTIVE_AT,
} from '../src/completion-report-integrity.js';
import { repairVerificationContractRow, repairVerificationContractRows } from '../src/queue-db-maintenance.js';

const PROMPT = `[Orbit] Prompt #6178 — verification contract fixture

## Task
Make the change.

## Verification
- desktop renders the result
- mobile renders the result

## FAILURE CONDITIONS
- Do not fabricate evidence.`;

function report(lines) {
  return { verification: lines.join('\n') };
}

test('#6178 silence and scaffold residue are UNANSWERED, never NOT-RUN', () => {
  const silent = evaluatePromptVerification({ promptText: PROMPT, report: report([]) });
  assert.deepEqual(silent.items.map(item => item.status), ['unreported', 'unreported']);
  assert.deepEqual(silent.items.map(item => item.evidence), ['No outcome reported', 'No outcome reported']);

  const scaffold = evaluatePromptVerification({
    promptText: PROMPT,
    report: report([
      '- PASS/FAIL/NOT-RUN | desktop renders the result | <one-line evidence note>',
      '- PASS | mobile renders the result | <one-line evidence note>',
    ]),
  });
  assert.deepEqual(scaffold.items.map(item => item.status), ['unreported', 'unreported']);
});

test('#6178 explicit NOT-RUN with a reason is answered and accepted', () => {
  const evaluated = evaluatePromptVerification({
    promptText: PROMPT,
    report: report([
      '- PASS | desktop renders the result | focused test passed',
      '- NOT-RUN | mobile renders the result | device lab unavailable',
    ]),
  });
  assert.equal(evaluated.state, 'verification_reported');
  assert.equal(evaluated.items[1].status, 'not-run');
  assert.equal(evaluated.items[1].answered, true);
  assert.equal(evaluated.canShip, true);
});

test('#6178 q561 legacy checklist is repaired on disk shape', () => {
  const row561 = {
    id: 561,
    status: 'completed',
    started_at: '2026-08-09 18:44:35',
    completed_at: '2026-08-09 18:55:08',
    report_seen_at: '2026-08-09T18:54:40.295Z',
    report_status: 'Shipped',
    commit_verified_hash: 'f4f53d509e349fa81bf004fd725f10ef86a7aaff',
    terminal_reason: JSON.stringify({
      state: 'VERIFICATION_UNREPORTED',
      evidence: {
        commit: 'f4f53d509e349fa81bf004fd725f10ef86a7aaff',
        canonicalVerdict: { terminalState: 'SHIPPED' },
        verificationChecklist: [
          { item: 'live count is single digits', status: 'not-run', evidence: 'No outcome reported' },
          { item: 'explicitly skipped check', status: 'not-run', evidence: 'server restart required' },
        ],
      },
    }),
  };
  const repair = repairVerificationContractRow(row561);
  assert.equal(repair.changed, true);
  assert.equal(repair.checklistChanged, true);
  assert.equal(repair.restored, true);
  assert.equal(repair.reason.state, 'SHIPPED');
  assert.equal(repair.reason.evidence.verificationChecklist[0].status, 'unreported');
  assert.equal(repair.reason.evidence.verificationChecklist[0].answered, false);
  assert.equal(repair.reason.evidence.verificationChecklist[1].status, 'not-run');

  const columns = Object.keys(row561);
  const stored = { ...row561 };
  const fakeDb = {
    prepare(sql) {
      if (/SELECT 1 FROM sqlite_master/.test(sql)) return { get: () => ({ present: 1 }) };
      if (/PRAGMA table_info/.test(sql)) return { all: () => columns.map(name => ({ name })) };
      if (/^SELECT /i.test(sql)) return { all: () => [{ ...stored }] };
      if (/^UPDATE prompts SET terminal_reason/i.test(sql)) {
        return { run: params => { stored.terminal_reason = params.terminal_reason; return { changes: 1 }; } };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
    transaction(fn) { return fn; },
  };
  const persisted = repairVerificationContractRows(fakeDb);
  assert.deepEqual(persisted, { checklistRows: 1, preContractRows: 1, total: 1 });
  const storedReason = JSON.parse(stored.terminal_reason);
  assert.equal(storedReason.state, 'SHIPPED');
  assert.equal(storedReason.evidence.verificationChecklist[0].status, 'unreported');
});

test('#6178 q557/q559/q560/q561 predate the contract and are not violations', () => {
  const rows = [
    [557, '2026-08-09 17:02:52'],
    [559, '2026-08-09 18:56:04'],
    [560, '2026-08-09 19:10:31'],
    [561, '2026-08-09 18:44:35'],
  ];
  for (const [id, started_at] of rows) {
    const row = {
      id,
      content: PROMPT,
      status: 'completed',
      started_at,
      report_seen_at: '2026-08-09T19:22:24.890Z',
      report_status: 'Shipped',
      commit_verified_hash: 'abcdef1',
      terminal_reason: {
        state: 'VERIFICATION_UNREPORTED',
        evidence: {
          canonicalVerdict: { terminalState: 'SHIPPED' },
          verificationChecklist: [{ item: 'desktop renders the result', status: 'not-run', evidence: 'No outcome reported' }],
        },
      },
    };
    const integrity = completionReportIntegrity(row);
    assert.equal(integrity.verificationContract.predatesContract, true, `q${id}`);
    assert.equal(integrity.verificationContract.summary, 'Verification: predates contract', `q${id}`);
    assert.equal(integrity.issues.some(issue => issue.code?.startsWith('verification-')), false, `q${id}`);
    assert.equal(normalizePreContractVerificationTerminalReason(row).state, 'SHIPPED', `q${id}`);
  }
  assert.equal(VERIFICATION_CONTRACT_EFFECTIVE_AT, '2026-08-09T19:21:38.000Z');
});

test('#6178 a pending approval has no verification state or queue-row footer', () => {
  const pending564 = completionReportIntegrity({
    id: 564,
    content: PROMPT,
    status: 'pending_approval',
    started_at: null,
    report_seen_at: null,
    report_status: null,
    report_summary: null,
    terminal_reason: null,
  });
  assert.equal(pending564.verificationContract, null);
  assert.equal(pending564.flagged, false);

  const sources = [
    readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
  ];
  for (const source of sources) assert.doesNotMatch(source, /Resolved from queue-row\./);
});

test('#6190 a post-contract report with unanswered items remains shipped and annotated', () => {
  const gate = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: PROMPT,
    terminalReason: { state: 'SHIPPED', evidence: { commit: 'abcdef1' } },
  });
  assert.equal(gate.verdict, 'shipped');
  assert.equal(gate.terminalReason.state, 'SHIPPED');
  assert.equal(gate.terminalReason.evidence.verificationContractVersion, 1);

  const integrity = completionReportIntegrity({
    content: PROMPT,
    status: 'completed',
    started_at: '2026-08-09 21:10:17',
    report_seen_at: '2026-08-09T21:13:30.063Z',
    report_status: 'Shipped',
    report_summary: 'Shipped.',
    terminal_reason: gate.terminalReason,
  });
  assert.equal(integrity.verificationContract.state, 'verification_unreported');
  assert.equal(integrity.verificationContract.summary, 'Verification: 0 of 2 checked, 2 need you');
  assert.equal(integrity.verificationContract.items.every(item => item.status === 'unreported'), true);
  assert.equal(integrity.suppressConflictingStatus, false);
});

test('#6178 every UI defaults to one collapsed summary and consumes canonical state', () => {
  const sources = {
    desktop: readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    pipeline: readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    mobile: readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
  };
  for (const [surface, source] of Object.entries(sources)) {
    assert.match(source, /<details|<details /, `${surface} defaults collapsed`);
    assert.match(source, /Verification:.*answered/, `${surface} renders one summary`);
    assert.match(source, /predates contract/, `${surface} explains pre-contract rows`);
    assert.doesNotMatch(source, /extractPromptVerificationItems|evaluatePromptVerification/, `${surface} does not re-evaluate`);
  }
  assert.doesNotMatch(sources.pipeline, /data-rp-verification-unreported/);
  assert.match(sources.desktop, /suppressConflictingStatus/);
  assert.match(sources.pipeline, /_suppressConflictingStatus/);
  assert.match(sources.mobile, /suppressConflictingStatus/);
});
