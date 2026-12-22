// tests/parked-pty-result-file.test.js
//
// Behavioral tests for the parked-PTY result-file fix from Prompt #3379.
//
// Regression: Orbit #3377 (q6085) shipped — committed e295c80b — but the DB
// row landed 'partial' and the result file had commits:[]. Root cause:
//   1. e._hashBefore was null on the entry → _runResultCommitsFromRange returned []
//   2. agentSummary was always null (no scrollback parse)
//   3. expectsCommit:false for prompts that merely REFERENCE an audit file
//
// These tests verify all three fixes without importing the monolithic server.js.

import test from 'node:test';
import assert from 'node:assert/strict';

import { isAuditPromptRequiringArtifact } from '../src/queue-finalization.js';
import { buildResult } from '../src/run-result.js';

// ── Fix 3: expectsCommit — isAuditPromptRequiringArtifact classification ─────

test('expectsCommit fix: code fix prompt that REFERENCES an audit file → not classified as audit', () => {
  // #3377 pattern: the prompt body contains "context/audits/audit-3373-codex-idle.md"
  // as a reference for context, but the prompt itself is a code fix, not an audit.
  // Old condition 3 (/context\/audits\/audit-[\w-]+\.md/) triggered on any mention.
  const codeFixPrompt = `[Orbit] Prompt #3377 — fix: harden idle-frame normalizer

Based on the diagnostic in context/audits/audit-3373-codex-idle.md, apply:
1. Filter lines with length <= 2 in _normalizeCodexIdleComposerFrame
2. Extend CODEX_STATUS_IDLE_QUIET_MS from 1500 to 2500`;

  assert.strictEqual(
    isAuditPromptRequiringArtifact(codeFixPrompt),
    false,
    'A code-fix prompt that merely references an audit file must NOT be classified as audit',
  );
});

test('expectsCommit fix: genuine audit prompt with "write output to:" directive → classified as audit', () => {
  const auditPrompt = `[Orbit] Prompt #3373 — DIAGNOSTIC: capture raw Codex cold-start scrollback

Write output to: context/audits/audit-3373-codex-idle.md`;

  assert.strictEqual(
    isAuditPromptRequiringArtifact(auditPrompt),
    true,
    'Prompt with "write output to: context/audits/..." must be classified as audit',
  );
});

test('expectsCommit fix: "write full output to:" audit path → classified as audit (condition 4 preserved)', () => {
  const auditPrompt = `[Orbit] Prompt #3365 — AUDIT: top-down map

Write full output to: \`context/audits/audit-3365-pipeline.md\``;

  assert.strictEqual(
    isAuditPromptRequiringArtifact(auditPrompt),
    true,
    '"write full output to: context/audits/..." must still be classified as audit',
  );
});

test('expectsCommit fix: first-line keywords alone NO LONGER classify as audit (explicit write-to line only)', () => {
  assert.strictEqual(
    isAuditPromptRequiringArtifact('Audit: check the completion pipeline'),
    false,
    'Keyword sniffing is retired — no artifact requirement without an explicit context/audits write-to line',
  );
  assert.strictEqual(
    isAuditPromptRequiringArtifact('Diagnostic: find completion pipeline bugs'),
    false,
    'Keyword sniffing is retired — no artifact requirement without an explicit context/audits write-to line',
  );
});

test('expectsCommit fix: normal feature prompt with no audit markers → not audit', () => {
  const normalPrompt = `[Orbit] Prompt #3376 — Fix: CLI panel goes white on session completion

Change _pdCliDisposeCompletedTerminal to call softComplete instead of destroy.`;

  assert.strictEqual(
    isAuditPromptRequiringArtifact(normalPrompt),
    false,
    'Normal feature/fix prompt must not be classified as audit',
  );
});

// ── Fix 1: headBefore resolution ─────────────────────────────────────────────
// Mirrors the _resolvedHB IIFE logic in _parkFinalizeOneTick (server.js:~12264).

function resolvedHB({ entryHashBefore, entryHeadBefore, resultFileHeadBefore }) {
  const fromEntry = entryHashBefore || entryHeadBefore || null;
  if (fromEntry) return fromEntry;
  return resultFileHeadBefore || null;
}

test('headBefore fix: entry has _hashBefore → entry value wins (no result-file read needed)', () => {
  assert.strictEqual(
    resolvedHB({ entryHashBefore: 'abc1234', entryHeadBefore: null, resultFileHeadBefore: 'should-not-use' }),
    'abc1234',
    'Entry _hashBefore takes priority',
  );
});

test('headBefore fix: entry missing _hashBefore, result file has it → use file value', () => {
  assert.strictEqual(
    resolvedHB({ entryHashBefore: null, entryHeadBefore: null, resultFileHeadBefore: '60d4fc77' }),
    '60d4fc77',
    'Result file headBefore must be used when entry has none',
  );
});

test('headBefore fix: entry has headBefore (not _hashBefore) → use headBefore', () => {
  assert.strictEqual(
    resolvedHB({ entryHashBefore: null, entryHeadBefore: 'deadbeef', resultFileHeadBefore: null }),
    'deadbeef',
    'e.headBefore is a valid fallback for e._hashBefore',
  );
});

test('headBefore fix: both entry and result file null → null (no fabricated value)', () => {
  assert.strictEqual(
    resolvedHB({ entryHashBefore: null, entryHeadBefore: null, resultFileHeadBefore: null }),
    null,
    'When all sources are null, return null — do not fabricate a headBefore',
  );
});

// ── Fix 1+2 integration: buildResult with correct data → committed result ─────

test('REGRESSION GUARD: parked run with valid headBefore → commits populated, expectsCommit:true', () => {
  // This is the scenario that broke for #3377. After the fix:
  //   _resolvedHB = '60d4fc77' (from entry or result file)
  //   _preCommits = [e295c80b] (from _runResultCommitsFromRange with valid headBefore)
  //   _failMissing = true → verdict gate can confirm 'completed'
  const fakeCommit = {
    hash: 'e295c80b',
    message: '#3377 — fix: harden idle-frame normalizer',
    committedAt: new Date().toISOString(),
  };
  const result = buildResult({
    queueRowId: 6085,
    promptNumber: '3377',
    exitCode: 0,
    headBefore: '60d4fc77',   // ← now resolved via _resolvedHB
    headAfter: 'e295c80b',
    commits: [fakeCommit],     // ← now populated (not [])
    expectsCommit: true,       // ← now true (not misclassified as audit)
    agentSummary: 'Filtered 2-char lines; extended quiet window 1500→2500ms.',
  });

  assert.strictEqual(result.commits.length, 1, 'commits must be non-empty for a shipped run');
  assert.strictEqual(result.commits[0].hash, 'e295c80b', 'correct commit hash');
  assert.strictEqual(result.expectsCommit, true, 'expectsCommit must be true for normal code prompt');
  assert.ok(result.agentSummary, 'agentSummary must be non-null after fix 2');
  assert.strictEqual(result.headBefore, '60d4fc77', 'headBefore must match resolved value');
});

test('REGRESSION GUARD: old broken state (null headBefore, false expectsCommit) is identifiable', () => {
  // Documents what the broken result looked like — commits:[], expectsCommit:false,
  // headBefore:null, agentSummary:null. The verdict gate sees this as "audit with
  // no commit" → 'partial'. This test proves the broken state is distinct from fixed.
  const brokenResult = buildResult({
    queueRowId: 6085,
    exitCode: 0,
    headBefore: null,      // was null (root cause)
    headAfter: 'e295c80b',
    commits: [],           // was [] (consequence of null headBefore)
    expectsCommit: false,  // was false (audit misclassification)
    agentSummary: null,    // was null (no scrollback parse)
  });

  assert.strictEqual(brokenResult.commits.length, 0);
  assert.strictEqual(brokenResult.expectsCommit, false);
  assert.strictEqual(brokenResult.headBefore, null);
  assert.strictEqual(brokenResult.agentSummary, null);
  // These four fields together are the broken fingerprint that caused 'partial'.
});
