import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { applyPromptVerificationVerdictGate } from '../src/completion-report-integrity.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { settleAdvisoryVerificationRows } from '../src/queue-db-maintenance.js';
import { DatabaseSync } from './helpers/sqlite.mjs';


// Board #23: the sweep PROPOSES and the caller publishes through the canonical
// verdict gate. These suites are about DISCOVERY — which rows are candidates,
// which are skipped and why, how many Git checks run, and when the sweep is
// allowed to start — so they supply a minimal publisher and leave the AUTHORITY
// contract (verdict_source / rank / write_seq / history / precedence) to
// tests/advisory-settlement-through-gate-6522.test.mjs, which asserts it against
// the real gate on a real queue database.
/** The sweep's counters, without the proposal list it now also returns. */
function counters({ settlements, ...rest } = {}) {
  return rest;
}

function fixturePublisher(db) {
  const update = db.prepare(`UPDATE prompts
       SET status = 'completed', verdict = 'shipped', terminal_reason = @terminal_reason
     WHERE id = @id`);
  return ({ id, terminalReason }) => update.run({
    id,
    terminal_reason: JSON.stringify(terminalReason),
  }).changes > 0;
}

const PROMPT = `[Orbit] Prompt #6190 — fixture

## Verification
- renders the checklist
- dependency launches`;

function unansweredReason() {
  return JSON.stringify({
    state: 'VERIFICATION_UNREPORTED',
    headline: 'verification unanswered: renders the checklist; dependency launches',
    evidence: {
      verificationState: 'verification_unreported',
      verificationContractVersion: 1,
      canonicalVerdict: { terminalState: 'SHIPPED', commitEvidence: { attributed: true, reachable: true } },
      verificationChecklist: [
        { item: 'renders the checklist', status: 'unreported', evidence: 'No outcome reported', answered: false },
        { item: 'dependency launches', status: 'unreported', evidence: 'No outcome reported', answered: false },
      ],
    },
  });
}

test('#6190 git-supported Shipped is not gated by zero verification answers', () => {
  const result = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: PROMPT,
    terminalReason: { state: 'SHIPPED', evidence: { commit: 'abcdef1234567890' } },
  });
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.verificationState, 'verification_unreported');
  assert.equal(result.checklist.filter(item => item.answered).length, 0);
  assert.equal(result.terminalReason.evidence.verificationAdvisory, true);
});

test('#6358 explicit FAIL is recorded without blocking Shipped', () => {
  const result = applyPromptVerificationVerdictGate({
    verdict: 'shipped',
    promptText: PROMPT,
    terminalReason: {
      state: 'SHIPPED',
      evidence: {
        commit: 'abcdef1234567890',
        verificationChecklist: [
          { item: 'renders the checklist', status: 'fail', evidence: 'snapshot mismatch', answered: true },
          { item: 'dependency launches', status: 'pass', evidence: 'dependency launched', answered: true },
        ],
      },
    },
  });
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationState, 'verification_failed');
  assert.equal(result.terminalReason.evidence.verificationReviewRequired, true);
});

test('#6358 startup re-settles unanswered and verification-failed rows but no unrelated failures', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.transaction = fn => fn;
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      status TEXT,
      verdict TEXT,
      report_status TEXT,
      commit_verified_hash TEXT,
      terminal_reason TEXT
    )`);
    const insert = db.prepare(`INSERT INTO prompts
      (id, status, verdict, report_status, commit_verified_hash, terminal_reason)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (let id = 1; id <= 19; id += 1) {
      insert.run(id, 'partial', 'partial', 'Partial', id.toString(16).padStart(40, 'a'), unansweredReason());
    }
    insert.run(20, 'partial', 'partial', 'Partial', 'b'.repeat(40), JSON.stringify({
      state: 'VERIFICATION_FAILED',
      evidence: {
        verificationState: 'verification_failed',
        verificationContractVersion: 1,
        verificationChecklist: [{ item: 'renders the checklist', status: 'fail', evidence: 'real failure', answered: true }],
      },
    }));
    insert.run(21, 'partial', 'partial', 'Partial', 'c'.repeat(40), JSON.stringify({
      state: 'WORK_NOT_COMMITTED', evidence: {},
    }));

    const runGit = (_root, args) => {
      if (args[0] === 'merge-base') return { status: 0 };
      return { status: 0, stdout: 'd'.repeat(40) };
    };
    const result = settleAdvisoryVerificationRows(db, {
      projectRoot: '/fixture', runGit, publishSettlement: fixturePublisher(db),
    });
    assert.deepEqual(counters(result), {
      candidates: 21,
      settled: 20,
      skippedUnreachable: 0,
      skippedFailed: 1,
      skippedUnparseable: 0,
      total: 20,
    });
    assert.equal(db.prepare("SELECT count(*) AS count FROM prompts WHERE status='completed' AND verdict='shipped'").get().count, 20);
    assert.deepEqual(
      { ...db.prepare('SELECT status, verdict FROM prompts WHERE id = 20').get() },
      { status: 'completed', verdict: 'shipped' },
    );
    assert.deepEqual(
      { ...db.prepare('SELECT status, verdict FROM prompts WHERE id = 21').get() },
      { status: 'partial', verdict: 'partial' },
    );

    const restored = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    const dependency = resolveDependencySatisfaction({ dependency: '1', queueRows: [restored] });
    assert.equal(dependency.satisfied, true);
    assert.equal(dependency.resolvedState, 'SHIPPED');
  } finally {
    db.close();
  }
});

test('#6190 checklist renderers and deliberate re-enable precondition remain in source', () => {
  const integrity = readFileSync(new URL('../src/completion-report-integrity.js', import.meta.url), 'utf8');
  const surfaces = [
    readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
  ];
  assert.match(integrity, /Verification is process evidence for the operator, never a shipping gate/);
  for (const source of surfaces) {
    assert.match(source, /Verification:.*checked/);
    assert.match(source, /verification-item|PromptVerificationItem/);
  }
});

// The report_status half of this concern moved to
// tests/advisory-settlement-through-gate-6522.test.mjs on 2026-08-20: the sweep no
// longer writes any terminal field itself, so status/verdict/report_status
// agreement is now a property of the canonical gate and is asserted there.
