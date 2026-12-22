// Golden regression fixtures for the verdict finalization layer (#4756).
// Seeded from 2026-07-07 real cases: Book #17 zero-padded tag, Reach q8447
// fallback-clone attribution, template-echo detection, and two-signal gate.
//
// Run: node --test tests/verdict-attribution.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  commitBelongsToPrompt,
  resolveAttributedCommit,
} from '../src/queue-finalization.js';

import { parseCompletionReport } from '../src/completion-log.js';

import { evaluateParkedPtyTwoSignalGate } from '../src/pty-two-signal.js';

// ─── Shared fixtures ──────────────────────────────────────────────────────────

// Book #17 real commit timestamp anchors (2026-07-07 era)
const SPAWN_ISO   = '2026-07-07T08:00:00.000Z';
const COMMIT_ISO  = '2026-07-07T09:30:00.000Z';
const COMMIT_HASH_A = 'a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4';
const COMMIT_HASH_B = 'beef0001beef0001beef0001beef0001beef0001a';

// ─── commitBelongsToPrompt — zero-pad tolerance ───────────────────────────────

test('commitBelongsToPrompt: "(#017)" tag matches prompt 17 (Book #17 real case)', () => {
  // Agent zero-padded the tag in the commit subject; finalization must still
  // attribute the commit to prompt 17.
  assert.equal(
    commitBelongsToPrompt({
      hashBefore: 'old',
      hashAfter: COMMIT_HASH_A,
      committedAt: COMMIT_ISO,
      spawnTimeIso: SPAWN_ISO,
      promptNumber: '17',
      message: '[Book] Prompt (#017) — Ship chapter 3',
    }),
    true,
    '"(#017)" must match prompt 17',
  );
});

test('commitBelongsToPrompt: "#170" does NOT match prompt 17', () => {
  // "#170" canonicalizes to "170", which != "17" — wrong prompt.
  assert.equal(
    commitBelongsToPrompt({
      hashBefore: 'old',
      hashAfter: COMMIT_HASH_B,
      committedAt: COMMIT_ISO,
      spawnTimeIso: SPAWN_ISO,
      promptNumber: '17',
      message: '[Book] Prompt #170 — Unrelated work',
    }),
    false,
    '"#170" must NOT match prompt 17',
  );
});

test('commitBelongsToPrompt: "#17" plain tag matches prompt 17', () => {
  assert.equal(
    commitBelongsToPrompt({
      hashBefore: 'old',
      hashAfter: COMMIT_HASH_A,
      committedAt: COMMIT_ISO,
      spawnTimeIso: SPAWN_ISO,
      promptNumber: '17',
      message: '[Book] Prompt #17 — Ship chapter 3',
    }),
    true,
  );
});

test('commitBelongsToPrompt: commit before spawn time is rejected', () => {
  assert.equal(
    commitBelongsToPrompt({
      hashBefore: 'old',
      hashAfter: COMMIT_HASH_A,
      committedAt: '2026-07-07T07:00:00.000Z', // before SPAWN_ISO
      spawnTimeIso: SPAWN_ISO,
      promptNumber: '17',
      message: 'Prompt #17 — some work',
    }),
    false,
  );
});

test('commitBelongsToPrompt: identical hashes (no new commit) → false', () => {
  assert.equal(
    commitBelongsToPrompt({
      hashBefore: COMMIT_HASH_A,
      hashAfter: COMMIT_HASH_A,
      committedAt: COMMIT_ISO,
      spawnTimeIso: SPAWN_ISO,
      promptNumber: '17',
      message: 'Prompt #17 — something',
    }),
    false,
  );
});

// ─── resolveAttributedCommit — zero-pad tag attribution ──────────────────────

test('resolveAttributedCommit: "(#017)"-tagged commit resolves for prompt 17 via tag source', () => {
  const result = resolveAttributedCommit({
    promptNumber: '17',
    recentCommits: [
      {
        hash: COMMIT_HASH_A,
        message: '[Book] Prompt (#017) — Ship chapter 3',
        committedAt: COMMIT_ISO,
        files: ['src/queue-finalization.js'],
      },
    ],
    spawnTimeIso: SPAWN_ISO,
  });
  assert.equal(result.source, 'tag', 'source must be "tag"');
  assert.equal(result.hash, COMMIT_HASH_A, 'hash must resolve to the zero-padded tagged commit');
});

test('resolveAttributedCommit: "#170"-tagged commit does NOT tag-resolve for prompt 17, and is excluded from run-window when owner is known', () => {
  // When the DB confirms that prompt #170 is a real row (isTagOwnerKnown), the
  // run-window guard also excludes the commit — it cannot be misattributed to #17.
  const result = resolveAttributedCommit({
    promptNumber: '17',
    recentCommits: [
      {
        hash: COMMIT_HASH_B,
        message: '[Book] Prompt #170 — Unrelated work',
        committedAt: COMMIT_ISO,
        files: ['src/queue-finalization.js'],
      },
    ],
    spawnTimeIso: SPAWN_ISO,
    isTagOwnerKnown: (n) => n === '170', // #170 is a real known prompt
  });
  assert.equal(result.hash, null, 'hash must be null: #170 is foreign and its owner is known');
  assert.equal(result.source, 'none');
});

test('resolveAttributedCommit: null promptNumber (fallback clone — Reach q8447 pattern) uses run-window for untagged commit', () => {
  // Fallback clone rows have prompt_number=NULL and fallback_from set to the
  // original row ID. resolveAttributedCommit receives promptNumber=null.
  // Without a label, tag matching is skipped entirely. An untagged commit
  // within the run window is returned via run-window attribution.
  const UNTAGGED_COMMIT = 'cafecafe00000000000000000000000000000001';
  const result = resolveAttributedCommit({
    promptNumber: null, // fallback clone: no prompt number recorded
    recentCommits: [
      {
        hash: UNTAGGED_COMMIT,
        message: 'Fix build output path',
        committedAt: COMMIT_ISO,
      },
    ],
    spawnTimeIso: SPAWN_ISO,
    authoritativeRunCommits: true,
    isCommitReachable: (hash) => hash === UNTAGGED_COMMIT,
  });
  // With no label, the untagged commit is within the run window → run-file
  assert.equal(result.source, 'run-file', 'fallback clone should resolve untagged commit via run-file');
  assert.equal(result.hash, UNTAGGED_COMMIT);
});

test('resolveAttributedCommit: null promptNumber does not claim a commit tagged with another known prompt number', () => {
  // A fallback clone row (promptNumber=null) must not claim a commit that
  // explicitly belongs to a real prompt (#42). The foreign tag excludes it from
  // run-window attribution when isTagOwnerKnown confirms the tag is real.
  const result = resolveAttributedCommit({
    promptNumber: null,
    recentCommits: [
      {
        hash: COMMIT_HASH_B,
        message: '[Project] Prompt #42 — Other work',
        committedAt: COMMIT_ISO,
      },
    ],
    spawnTimeIso: SPAWN_ISO,
    isTagOwnerKnown: (n) => n === '42', // #42 is a real known prompt
  });
  assert.equal(result.hash, null, 'must not claim commit whose tag owner is known to be another prompt');
});

// ─── parseCompletionReport — template echo vs real report ────────────────────

const TEMPLATE_REPORT = `
<completion_report>
STATUS: Shipped
(Write exactly one of: Shipped, Partial, or Failed — no brackets, no other text)
SUMMARY: Implement feature X and fix bug Y.
(Replace this with a 1-3 sentence summary of what was done)
FILES: src/components/Button.jsx, src/utils/helpers.js
COMMIT: 8a4b2c1d
NOTES: none
TOKENS: 4521 in / 892 out
</completion_report>
`;

const REAL_FAILED_REPORT = `
<completion_report>
STATUS: Failed
SUMMARY: Attempted to wire verdict scanner into the background scheduler but hit an import error at startup.
FILES: src/verdict-integrity-scheduler.js, scripts/verdict-integrity-scan.mjs
COMMIT: none
NOTES: Dynamic import path was incorrect; the relative path resolution failed in the Electron context.
TOKENS: 8210 in / 1240 out
</completion_report>
`;

const REAL_SHIPPED_REPORT = `
<completion_report>
STATUS: Shipped
SUMMARY: Added verdict integrity scanner and golden regression tests per #4756 requirements.
FILES: scripts/verdict-integrity-scan.mjs, src/verdict-integrity-scheduler.js, tests/verdict-attribution.test.js
COMMIT: fa4e7cc7
NOTES: none
TOKENS: 12500 in / 3200 out
</completion_report>
`;

test('parseCompletionReport: template echo with instructional lines must NOT parse as a terminal report', () => {
  const result = parseCompletionReport(TEMPLATE_REPORT);
  assert.equal(result.found, true, 'block found');
  assert.equal(result.templateLeak, true, 'templateLeak must be true for instruction lines');
  assert.equal(result.trusted, false, 'trusted must be false when templateLeak is detected');
  // A template-leaked report must not be acted on as a real status
  assert.ok(
    !result.report?.STATUS || result.trusted === false,
    'must not be usable as a real report',
  );
});

test('parseCompletionReport: real STATUS:Failed report must parse as terminal and trusted', () => {
  const result = parseCompletionReport(REAL_FAILED_REPORT);
  assert.equal(result.found, true);
  assert.equal(result.trusted, true);
  assert.equal(result.templateLeak, false, 'real report must not be flagged as template leak');
  assert.equal(result.report?.STATUS, 'Failed');
  assert.ok(!result.partial, 'complete Failed report must not be partial');
});

test('parseCompletionReport: real STATUS:Shipped report parses correctly', () => {
  const result = parseCompletionReport(REAL_SHIPPED_REPORT);
  assert.equal(result.found, true);
  assert.equal(result.trusted, true);
  assert.equal(result.report?.STATUS, 'Shipped');
  assert.match(result.report?.COMMIT || '', /^[0-9a-f]{4,}/i, 'COMMIT field must be a hash');
});

test('parseCompletionReport: no report block → found:false', () => {
  const result = parseCompletionReport('Agent ran out of tokens and produced no output.');
  assert.equal(result.found, false);
});

// ─── evaluateParkedPtyTwoSignalGate — two-signal requirement ─────────────────

test('evaluateParkedPtyTwoSignalGate: commit alone (no report) → wait', () => {
  // A commit alone is not enough to ship — the completion report is also required.
  assert.deepEqual(
    evaluateParkedPtyTwoSignalGate({
      reportSeen: false,
      reportedCommit: 'fa4e7cc7',
      commitVerified: true, // commit found in repo
    }),
    { action: 'wait', reason: 'missing-report' },
    'commit without report must wait',
  );
});

test('evaluateParkedPtyTwoSignalGate: report naming a verified commit → ship', () => {
  // Both signals present: the completion report names the commit AND the commit
  // exists in the repo. This is the happy path that triggers finalization.
  assert.deepEqual(
    evaluateParkedPtyTwoSignalGate({
      reportSeen: true,
      reportedCommit: 'fa4e7cc7',
      commitVerified: true,
    }),
    { action: 'ship', reason: 'both-signals' },
    'report + verified commit must ship',
  );
});

test('evaluateParkedPtyTwoSignalGate: report seen but commit not yet verified → wait', () => {
  assert.deepEqual(
    evaluateParkedPtyTwoSignalGate({
      reportSeen: true,
      reportedCommit: 'fa4e7cc7',
      commitVerified: false,
    }),
    { action: 'wait', reason: 'awaiting-commit-verification' },
  );
});

test('evaluateParkedPtyTwoSignalGate: report with COMMIT:none for commit-expecting prompt → wait', () => {
  // "none" as the reported commit is not allowed for commit-expecting prompts
  // even when quiesced — the prompt must produce a real commit.
  assert.deepEqual(
    evaluateParkedPtyTwoSignalGate({
      expectedOutcome: 'commit',
      reportSeen: true,
      reportedCommit: 'none',
      quiesced: true,
    }),
    { action: 'wait', reason: 'commitless-not-allowed' },
  );
});

test('evaluateParkedPtyTwoSignalGate: COMMIT:none for expected_outcome:none → commitless-finalize when quiesced', () => {
  // Audit prompts declare expected_outcome:none; COMMIT:none is valid for them.
  assert.deepEqual(
    evaluateParkedPtyTwoSignalGate({
      expectedOutcome: 'none',
      reportSeen: true,
      reportedCommit: 'none',
      quiesced: true,
    }),
    { action: 'commitless-finalize', reason: 'commitless-expected' },
  );
});
