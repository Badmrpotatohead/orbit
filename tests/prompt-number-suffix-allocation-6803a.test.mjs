// A suffixed prompt number had no way to exist in the ledger (2026-08-30).
//
// The push gate accepts a `#6803a` commit through exactly one door: an
// allocation labelled `6803` whose queue row is labelled `6803a`. When a second
// session appropriates a number, renames the owning row out of the way, and
// pushes its own suffixed commits, that door closes permanently -- the row now
// says something else and `git:claim` only mints integers, so no allocation for
// `6803a` can be created at all. Result on 2026-08-30: every push carrying
// those commits to master failed, which froze the publisher.
//
// Suffixed labels are legitimate (`33a`, `6803a`, `113b` all appear in the
// history), so the ledger gets a label column and the claim tool learns to mint
// one out of band. The number stays an integer; the label is what the gate reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ensurePromptNumberAssignmentSchema } from '../src/prompt-number-block-leases.js';
import { validatePromptNumberPush } from '../src/prompt-number-push-gate.js';
import { runPromptNumberClaim } from '../scripts/prompt-number-claim.mjs';

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-suffix-ledger-'));
  const db = new Database(join(dir, 'queue.db'));
  ensurePromptNumberAssignmentSchema(db);
  return { db, dir, path: join(dir, 'queue.db') };
}

test('the ledger can carry a suffixed label alongside its integer number', () => {
  const { db, dir } = ledger();
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(prompt_number_assignments)').all().map(row => row.name));
    assert.ok(columns.has('number_label'), 'a suffixed allocation needs somewhere to live');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('git:claim records historical suffixes, refuses guessed labels, and refuses duplicate labels', () => {
  const { db, dir, path } = ledger();
  try {
    assert.throws(() => runPromptNumberClaim({
      argv: ['--project', 'orbit', '--number', '6803a', '--db', path],
      DatabaseImpl: Database, gitExec: () => '', writeOutput: () => {},
    }), /no existing Git history/);
    const minted = runPromptNumberClaim({
      argv: ['--project', 'orbit', '--number', '6803a', '--db', path],
      DatabaseImpl: Database,
      gitExec: () => '[Orbit] Prompt #6803a — existing historical work',
      writeOutput: () => {},
    });
    assert.equal(minted.canonicalNumber, '6803a');
    const row = db.prepare('SELECT * FROM prompt_number_assignments').get();
    assert.equal(row.assigned_number, 6803, 'the integer number is unchanged');
    assert.equal(row.number_label, '6803a');
    assert.equal(row.source_node_id, 'out-of-band');
    assert.throws(() => runPromptNumberClaim({
      argv: ['--project', 'orbit', '--number', '6803a', '--db', path],
      DatabaseImpl: Database,
      gitExec: () => '[Orbit] Prompt #6803a — existing historical work',
      writeOutput: () => {},
    }), /already allocated/);
    // New integer issuance must go through the live authority.
    assert.throws(() => runPromptNumberClaim({
      argv: ['--project', 'orbit', '--number', '6803', '--db', path],
      DatabaseImpl: Database,
      writeOutput: () => {},
    }), /Fresh numbers require the live authority/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a suffixed out-of-band allocation satisfies the push gate', () => {
  const assignments = [{
    assignment_id: 'a1',
    project: 'orbit',
    assigned_number: 6803,
    canonical_number: 6803,
    number_label: '6803a',
    source_node_id: 'out-of-band',
    request_key: 'out-of-band:x',
    state: 'assigned',
    queue_row_id: null,
  }];
  const commits = [{ hash: 'abc123', subject: '[Orbit] Prompt #6803a — Lean mode-correct agent prompts' }];
  const clean = validatePromptNumberPush({ commits, assignments, promptRows: [], branch: 'orbit/workspace' });
  assert.deepEqual(clean.failures ?? clean, [], 'a minted suffixed allocation must not fail the gate');

  // The gate still refuses a suffixed tag nobody minted.
  const unminted = validatePromptNumberPush({
    commits: [{ hash: 'def456', subject: '[Orbit] Prompt #6899z — Unminted' }],
    assignments,
    promptRows: [],
    branch: 'orbit/workspace',
  });
  const failures = unminted.failures ?? unminted;
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, 'unminted');
});
