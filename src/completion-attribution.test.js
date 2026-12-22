// Verification harness for the completion commit-attribution fix.
// Tests the pure resolver + status derivation (queue-finalization.js) against the
// ownership-evidence contract: tags require corroboration; a time range alone
// never claims a commit. Includes boundary/dedup/never-HEAD guards. No network.
//   node --test src/completion-attribution.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAttributedCommit, deriveCompletionStatus, isCompletionLogOnlyCommit } from './queue-finalization.js';
import { parseCompletionReport } from './completion-log.js';

const SPAWN = '2026-05-31T20:00:00.000Z';
const BEFORE = '2026-05-31T19:00:00.000Z'; // before spawn (out of run window)
const AFTER = '2026-05-31T20:05:00.000Z';  // after spawn (in run window)

test('1: matching tag with changed-file evidence is attributed; status Shipped', () => {
  const r = resolveAttributedCommit({
    promptNumber: '100',
    recentCommits: [{
      hash: 'aaa1111',
      committedAt: AFTER,
      message: '[Orbit] Prompt #100 - feature',
      files: ['src/queue-finalization.js'],
    }],
    spawnTimeIso: SPAWN,
  });
  assert.equal(r.source, 'tag');
  assert.equal(r.hash, 'aaa1111');
  assert.equal(deriveCompletionStatus({ status: 'completed', hasResolvedCommit: !!r.hash, hasUsableSummary: false }), 'completed');
});

test('2: only the first of two prompts committed -> second resolves "none", not the first\'s commit (#2874/#2875)', () => {
  const X = 'bbb2222'; // #100's commit, made before #101 spawned
  const claimed = new Set([X.slice(0, 8)]);
  const r = resolveAttributedCommit({
    promptNumber: '101',
    recentCommits: [{ hash: X, committedAt: BEFORE, message: '[Orbit] Prompt #100 - x' }],
    spawnTimeIso: SPAWN,
    isClaimedByOther: (h) => claimed.has(String(h).slice(0, 8)),
  });
  assert.equal(r.hash, null);
  assert.equal(r.source, 'none');
});

test('3: matching tag with directly observed hash is attributed as observed ownership', () => {
  const Y = 'ccc3333';
  const r = resolveAttributedCommit({
    promptNumber: '2870',
    recentCommits: [{ hash: Y, committedAt: AFTER, message: '[Orbit] #2870 - completion' }],
    spawnTimeIso: SPAWN,
    isClaimedByOther: () => false,
    directEvidenceHashes: [Y],
  });
  assert.equal(r.source, 'observed');
  assert.equal(r.hash, Y);
});

test('4: audit (no commit, has summary) -> Completed/none, NOT Failed', () => {
  const r = resolveAttributedCommit({ promptNumber: '2875', recentCommits: [], spawnTimeIso: SPAWN });
  assert.equal(r.hash, null);
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: false,
    hasUsableSummary: true,
    expectsCommit: false,
  }), 'completed');
});

test('5: parked, no commit, no summary -> Partial/needs-review, none', () => {
  const r = resolveAttributedCommit({ promptNumber: '2809', recentCommits: [], spawnTimeIso: SPAWN });
  assert.equal(r.hash, null);
  assert.equal(deriveCompletionStatus({ status: 'completed', hasResolvedCommit: false, hasUsableSummary: false }), 'partial');
});

test('6: PTY completion_report is extractable; status per Leg 2', () => {
  const scroll = [
    'agent noise line', '\x1b[32mcolored\x1b[0m',
    '<completion_report>',
    'STATUS: shipped',
    'SUMMARY: Migrated the dashboard across two files.',
    'FILES: a.js, b.js',
    'COMMIT: none',
    'NOTES: Completed the migration across two files cleanly; verified with node check.',
    '</completion_report>',
    'trailing noise',
  ].join('\n');
  const parsed = parseCompletionReport(scroll);
  assert.equal(parsed.found, true);
  assert.ok(parsed.notes && parsed.notes.trim().length >= 12);
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: false,
    hasUsableSummary: true,
    expectsCommit: false,
  }), 'completed');
});

test('7: all four project tag formats match when corroborated by changed files', () => {
  for (const msg of ['[Orbit] Prompt #244 - x', '[DanceOS] Prompt #244 - x', '[Reach] Prompt #244 - x', '#244 bare commit']) {
    const r = resolveAttributedCommit({
      promptNumber: '244',
      recentCommits: [{ hash: 'ddd4444', committedAt: AFTER, message: msg, files: ['src/queue-finalization.js'] }],
      spawnTimeIso: SPAWN,
    });
    assert.equal(r.source, 'tag', `tag format not matched: ${msg}`);
    assert.equal(r.hash, 'ddd4444');
  }
});

test('8: idempotent — re-finalize preserves a valid persisted confirmed owner', () => {
  const Y = 'ccc3333';
  const r = resolveAttributedCommit({
    promptNumber: '2870',
    confirmed: { hash: Y },
    recentCommits: [{ hash: Y, committedAt: AFTER, message: '[Orbit] #2870 - x', files: ['src/queue-finalization.js'] }],
    spawnTimeIso: SPAWN,
    isClaimedByOther: () => false, // recorded under #2870 itself, never flagged as "other"
  });
  assert.equal(r.hash, Y);
  assert.equal(r.source, 'confirmed');
});

test('#2922m: run-window does NOT steal a commit tagged for a different KNOWN prompt (#2961 vs #2958)', () => {
  // #2961's run window contains a commit explicitly tagged "#2958". #2958 is a real
  // (known) prompt that will claim it by tag — #2961 must NOT grab it via run-window.
  const r = resolveAttributedCommit({
    promptNumber: '2961',
    recentCommits: [{ hash: 'abc8888', committedAt: AFTER, message: '[Orbit] Prompt #2958 — Antigravity panel' }],
    spawnTimeIso: SPAWN,
    isTagOwnerKnown: (n) => n === '2958',
  });
  assert.equal(r.hash, null);
  assert.equal(r.source, 'none');
});

test('#2922m: a foreign prompt tag is never recovered merely because its number is unknown', () => {
  const Y = 'ccc3333';
  const r = resolveAttributedCommit({
    promptNumber: '2870',
    recentCommits: [{ hash: Y, committedAt: AFTER, message: '[Orbit] #2203 - completion log' }],
    spawnTimeIso: SPAWN,
    isTagOwnerKnown: () => false,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('tag match does not false-match #248 inside #2480', () => {
  const r = resolveAttributedCommit({
    promptNumber: '248',
    recentCommits: [{ hash: 'eee5555', committedAt: BEFORE, message: '[Orbit] Prompt #2480 - x' }],
    spawnTimeIso: SPAWN, // also out of window, so no run-window grab either
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('tag-only commits are ambiguous and never attributed without ownership evidence', () => {
  const r = resolveAttributedCommit({
    promptNumber: '248',
    recentCommits: [{ hash: 'tag248', committedAt: AFTER, message: '[Orbit] Prompt #248 - tag only' }],
    spawnTimeIso: SPAWN,
  });
  assert.equal(r.hash, null);
  assert.equal(r.source, 'none');
  assert.equal(r.classification, 'ambiguous');
});

const RUN_END = '2026-05-31T20:10:00.000Z'; // prompt finished 10min after SPAWN
const LATE = '2026-05-31T22:00:00.000Z';    // unrelated commit ~2h after the run ended

test('#3411 upper bound: run-window does NOT grab an untagged commit made after the run ended', () => {
  // Without endTimeIso this grabbed the late untagged commit and mislabeled it
  // "Shipped as #3411" (proved live by rechecking #3411 → unrelated commit 015b35f).
  const r = resolveAttributedCommit({
    promptNumber: '3411',
    recentCommits: [{ hash: 'fff9999', committedAt: LATE, message: '[Orbit] unrelated later work, untagged' }],
    spawnTimeIso: SPAWN,
    endTimeIso: RUN_END,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#3411: an untagged commit within the run window is ambiguous, never silently claimed', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3411',
    recentCommits: [{ hash: 'fff9999', committedAt: AFTER, message: '[Orbit] untagged in-window work', files: ['src/server.js'] }],
    spawnTimeIso: SPAWN,
    endTimeIso: RUN_END,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
  assert.equal(r.classification, 'ambiguous');
});

test('#3452 GAP-6: run-window does NOT attribute an untagged Revert neighbor commit', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3452',
    recentCommits: [{ hash: 'rev3452', committedAt: AFTER, message: 'Revert "unrelated neighbor commit"' }],
    spawnTimeIso: SPAWN,
    endTimeIso: RUN_END,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#3452: reachable authoritative run-file commit is attributed despite lacking a tag', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3452',
    recentCommits: [{ hash: 'work3452', committedAt: AFTER, message: 'Update queue finalization attribution', files: ['src/queue-finalization.js'] }],
    spawnTimeIso: SPAWN,
    endTimeIso: RUN_END,
    authoritativeRunCommits: true,
    isCommitReachable: (hash) => hash === 'work3452',
  });
  assert.equal(r.source, 'run-file');
  assert.equal(r.hash, 'work3452');
});

test('#3452: unreachable authoritative run-file commits are rejected', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3452',
    recentCommits: [{
      hash: 'stale3452',
      committedAt: AFTER,
      message: 'Update queue finalization attribution',
      files: ['src/queue-finalization.js'],
    }],
    spawnTimeIso: SPAWN,
    endTimeIso: RUN_END,
    authoritativeRunCommits: true,
    isCommitReachable: () => false,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#3411: omitting endTimeIso does not re-enable time-window-only attribution', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3411',
    recentCommits: [{ hash: 'fff9999', committedAt: LATE, message: '[Orbit] untagged work, no end bound' }],
    spawnTimeIso: SPAWN,
    // endTimeIso omitted, but no ownership evidence exists.
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#4752 restore bound: tagged commit after completed_at plus grace restores as none', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3474',
    recentCommits: [{
      hash: '52c122a6',
      committedAt: '2026-07-07T15:45:00.000Z',
      message: '[Orbit] Prompt #3474 - unrelated same-number work',
    }],
    spawnTimeIso: '2026-06-18T12:00:00.000Z',
    endTimeIso: '2026-06-18T12:15:00.000Z',
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#4752 restore bound: tagged commit inside completed_at grace with evidence is attributed', () => {
  const r = resolveAttributedCommit({
    promptNumber: '4752',
    recentCommits: [{
      hash: 'today4752',
      committedAt: '2026-07-07T14:20:00.000Z',
      message: '[Orbit] Prompt #4752 - restore attribution fix',
      files: ['src/queue-finalization.js'],
    }],
    spawnTimeIso: '2026-07-07T14:00:00.000Z',
    endTimeIso: '2026-07-07T14:05:00.000Z',
  });
  assert.equal(r.source, 'tag');
  assert.equal(r.hash, 'today4752');
});

test('#4752 restore bound: missing completed_at accepts matching tag with ownership evidence', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3474',
    recentCommits: [{
      hash: '52c122a6',
      committedAt: '2026-07-07T15:45:00.000Z',
      message: '[Orbit] Prompt #3474 - no terminal timestamp',
      files: ['src/queue-finalization.js'],
    }],
    spawnTimeIso: '2026-06-18T12:00:00.000Z',
  });
  assert.equal(r.source, 'tag');
  assert.equal(r.hash, '52c122a6');
});

test('a commit already claimed by another prompt is never reused (80209fe on three prompts)', () => {
  const r = resolveAttributedCommit({
    promptNumber: '249',
    recentCommits: [{ hash: '80209fe', committedAt: AFTER, message: '[Orbit] Prompt #249 - x' }],
    spawnTimeIso: SPAWN,
    isClaimedByOther: (h) => String(h).startsWith('80209fe'),
  });
  assert.equal(r.hash, null);
  assert.equal(r.source, 'none');
});

test('caller-confirmed commit wins (and is not reused if claimed)', () => {
  const ok = resolveAttributedCommit({
    promptNumber: '300', confirmed: { hash: 'fff6666' },
    recentCommits: [{ hash: 'ggg7777', committedAt: AFTER, message: 'Prompt #300' }], spawnTimeIso: SPAWN,
  });
  assert.equal(ok.source, 'confirmed');
  assert.equal(ok.hash, 'fff6666');
  const claimed = resolveAttributedCommit({
    promptNumber: '300', confirmed: { hash: 'fff6666' },
    recentCommits: [], spawnTimeIso: SPAWN, isClaimedByOther: () => true,
  });
  assert.equal(claimed.hash, null); // claimed by other -> not reused, falls through to none
});

test('never falls back to raw HEAD: untagged, out-of-window commit -> none', () => {
  const r = resolveAttributedCommit({
    promptNumber: '500',
    recentCommits: [{ hash: 'hhh8888', committedAt: BEFORE, message: 'unrelated previous prompt work' }],
    spawnTimeIso: SPAWN,
  });
  assert.equal(r.hash, null);
  assert.equal(r.source, 'none');
});

test('Leg 2 leaves failed / needs_input untouched (even with a commit in the window)', () => {
  assert.equal(deriveCompletionStatus({ status: 'failed', hasResolvedCommit: false, hasUsableSummary: true }), 'failed');
  assert.equal(deriveCompletionStatus({ status: 'failed', hasResolvedCommit: true, hasUsableSummary: true }), 'failed');
  assert.equal(deriveCompletionStatus({ status: 'needs_input', hasResolvedCommit: true, hasUsableSummary: true }), 'needs_input');
});

test('#3066: code prompts with summary only and no commit demote to partial', () => {
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: false,
    hasUsableSummary: true,
    expectsCommit: true,
  }), 'partial');
});

test('#3066: artifact prompts with summary only and no commit remain completed', () => {
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: false,
    hasUsableSummary: true,
    expectsCommit: false,
  }), 'completed');
});

test('#3066: code prompts with a real commit remain completed', () => {
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: true,
    hasUsableSummary: false,
    expectsCommit: true,
  }), 'completed');
});

test('#3066: completion-log-only commits do not satisfy expectsCommit prompts', () => {
  const commit = { hash: 'log3066', files: ['COMPLETION_LOG.md'] };
  assert.equal(isCompletionLogOnlyCommit(commit), true);
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: !isCompletionLogOnlyCommit(commit),
    hasUsableSummary: true,
    expectsCommit: true,
  }), 'partial');
});

test('#3066: bookkeeping-only commits cannot satisfy a matching tag', () => {
  const r = resolveAttributedCommit({
    promptNumber: '3066',
    recentCommits: [{
      hash: 'log3066',
      committedAt: AFTER,
      message: '[Orbit] Prompt #3066 - completion log update',
      files: ['COMPLETION_LOG.md'],
    }],
    spawnTimeIso: SPAWN,
  });
  assert.equal(r.source, 'none');
  assert.equal(r.hash, null);
});

test('#2922k: a MONITOR-killed run that committed is promoted to partial (committed work is never failed)', () => {
  // Clean exit plus monitor kill but NO commit -> session failed, not Partial.
  assert.equal(deriveCompletionStatus({
    status: 'completed',
    hasResolvedCommit: false,
    killedByMonitor: true,
    expectsCommit: true,
  }), 'failed');
  // Kill monitor marked it failed (inactivity / stuck / orphan / no-output) but the
  // run committed its OWN work -> not a failure; promote to partial (shipped, needs review).
  assert.equal(deriveCompletionStatus({ status: 'failed', hasResolvedCommit: true, killedByMonitor: true }), 'partial');
  // Monitor-killed but NO commit -> genuinely failed, stays failed.
  assert.equal(deriveCompletionStatus({ status: 'failed', hasResolvedCommit: false, killedByMonitor: true }), 'failed');
  // Agent-DECLARED failure (no monitor flag) even with a commit -> respect the agent's verdict.
  assert.equal(deriveCompletionStatus({ status: 'failed', hasResolvedCommit: true, killedByMonitor: false }), 'failed');
});

test('Leg 2: incoming Partial UPGRADES to Shipped when this prompt\'s own commit is found (#2870)', () => {
  // Runner couldn't confirm the commit (wrong-number tag) -> arrives as 'partial';
  // run-window attribution found the commit -> should become Shipped.
  assert.equal(deriveCompletionStatus({ status: 'partial', hasResolvedCommit: true, hasUsableSummary: false }), 'completed');
  // No own commit -> stays Partial.
  assert.equal(deriveCompletionStatus({ status: 'partial', hasResolvedCommit: false, hasUsableSummary: true }), 'partial');
});
