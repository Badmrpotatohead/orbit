import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { recoverAlreadyShippedIdleSessionForReaper } from '../src/server.js';

function makeTmpDir() {
  const dir = join(tmpdir(), `orbit-reaper-recovery-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('inactivity reaper recovery: shipped completion-log entry without report signal does not fire completion', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, '| #3065 | Shipped | Fix reaper | abc1234 | 2026-06-04 |\n', 'utf8');
    const signals = [];

    const recovered = await recoverAlreadyShippedIdleSessionForReaper({
      slug: 'orbit',
      row: { started_at: '2026-06-04T20:00:00.000Z' },
      promptNumber: '3065',
      completionLogPath: logPath,
      projectRoot: dir,
      nowMs: Date.parse('2026-06-04T20:12:00.000Z'),
      fireCompletionSignal: reason => signals.push(reason),
      getCommitsInWindow: async () => {
        throw new Error('commit lookup should not be needed when log entry shipped');
      },
    });

    assert.equal(recovered, false);
    assert.deepEqual(signals, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inactivity reaper recovery: shipped completion-log entry with report signal wakes verifier instead of kill', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, '| #3065 | Shipped | Fix reaper | abc1234 | 2026-06-04 |\n', 'utf8');
    const signals = [];

    const recovered = await recoverAlreadyShippedIdleSessionForReaper({
      slug: 'orbit',
      row: { started_at: '2026-06-04T20:00:00.000Z' },
      promptNumber: '3065',
      completionLogPath: logPath,
      projectRoot: dir,
      nowMs: Date.parse('2026-06-04T20:12:00.000Z'),
      fireCompletionSignal: reason => signals.push(reason),
      getCommitsInWindow: async () => {
        throw new Error('commit lookup should not be needed when log entry shipped');
      },
      twoSignalState: { report_seen_at: '2026-06-04T20:10:00.000Z' },
    });

    assert.equal(recovered, true);
    assert.deepEqual(signals, ['inactivity-reaper-shipped-recovery']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// KEEP — re-decided during the Stage C2 enforcement refresh (2026-08-19).
//
// C2 ("completion-signal inversion: git evidence can settle a run") inverted
// completion authority so that git evidence CAN settle a run without a scraped
// report, and its commit message flags this pin as the reason the spawn-window
// refusal survived. Re-examined on the merits, the refusal is still correct,
// because C2's evaluator and this path do not prove the same thing:
//
//   C2's git-evidence evaluator settles only after 180s with no new meaningful
//   output and no work indicator, reads the row's OWN run branch through B5's
//   strict reader, and adopts through the exact-owner writer.
//
//   This path asks a much weaker question: did ANY commit touching ANY
//   non-completion-log file appear anywhere in the PROJECT between spawn-60s and
//   now. It is project-wide, not run-branch-scoped; it is not owner-attributed;
//   and it imposes no quiet window of its own — the fixture below fires 12
//   minutes after spawn on a commit made at minute 5.
//
// Orbit runs three sessions in parallel by design, so on a shared worktree a
// sibling row's commit lands inside this row's spawn window and is
// indistinguishable here. Dropping the refusal would therefore not be "C2
// already covers this"; it would swap C2's narrow attributed rule for a wide
// unattributed one and reintroduce exactly the misattribution class that
// verified commit ownership exists to prevent.
//
// The refusal is also already scoped to the case C2 handles better elsewhere:
// commitless-expected rows are exempt, and a row that HAS a report signal
// proceeds (see the next test). Only the unattributed, no-report case is
// refused. Delete this pin only alongside owner-scoped evidence here.
test('inactivity reaper recovery: real commit in spawn window without report signal does not fire completion', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, '| #3064 | Failed | old timeout | none | 2026-06-04 |\n', 'utf8');
    const signals = [];

    const recovered = await recoverAlreadyShippedIdleSessionForReaper({
      slug: 'orbit',
      row: { started_at: '2026-06-04T20:00:00.000Z' },
      promptNumber: '3064',
      completionLogPath: logPath,
      projectRoot: dir,
      nowMs: Date.parse('2026-06-04T20:12:00.000Z'),
      fireCompletionSignal: reason => signals.push(reason),
      getCommitsInWindow: async () => [{
        hash: 'def5678',
        committedAt: '2026-06-04T20:05:00.000Z',
        files: ['src/server.js', 'tests/inactivity-reaper-shipped-recovery.test.js'],
      }],
    });

    assert.equal(recovered, false);
    assert.deepEqual(signals, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inactivity reaper recovery: real commit in spawn window with report signal wakes verifier', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, '| #3064 | Failed | old timeout | none | 2026-06-04 |\n', 'utf8');
    const signals = [];

    const recovered = await recoverAlreadyShippedIdleSessionForReaper({
      slug: 'orbit',
      row: { started_at: '2026-06-04T20:00:00.000Z' },
      promptNumber: '3064',
      completionLogPath: logPath,
      projectRoot: dir,
      nowMs: Date.parse('2026-06-04T20:12:00.000Z'),
      fireCompletionSignal: reason => signals.push(reason),
      getCommitsInWindow: async () => [{
        hash: 'def5678',
        committedAt: '2026-06-04T20:05:00.000Z',
        files: ['src/server.js', 'tests/inactivity-reaper-shipped-recovery.test.js'],
      }],
      twoSignalState: { report_seen_at: '2026-06-04T20:10:00.000Z' },
    });

    assert.equal(recovered, true);
    assert.deepEqual(signals, ['inactivity-reaper-shipped-recovery']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inactivity reaper recovery: no log entry and no real commit leaves kill path unchanged', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, '| #3064 | Failed | old timeout | none | 2026-06-04 |\n', 'utf8');
    const signals = [];

    const recovered = await recoverAlreadyShippedIdleSessionForReaper({
      slug: 'orbit',
      row: { started_at: '2026-06-04T20:00:00.000Z' },
      promptNumber: '3065',
      completionLogPath: logPath,
      projectRoot: dir,
      nowMs: Date.parse('2026-06-04T20:12:00.000Z'),
      fireCompletionSignal: reason => signals.push(reason),
      getCommitsInWindow: async () => [{
        hash: 'abc9999',
        committedAt: '2026-06-04T20:05:00.000Z',
        files: ['COMPLETION_LOG.md'],
      }],
    });

    assert.equal(recovered, false);
    assert.deepEqual(signals, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
