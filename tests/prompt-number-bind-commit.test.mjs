import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import Database from './helpers/sqlite.mjs';
import { ensurePromptNumberAssignmentSchema, reconcileUnattachedPromptNumberAssignmentsWithDb } from '../src/prompt-number-block-leases.js';
import { runPromptNumberClaim } from '../scripts/prompt-number-claim.mjs';
import { runPromptNumberPrePushGate } from '../scripts/prompt-number-pre-push-gate.mjs';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-bind-${randomUUID()}`);
const repo = join(root, 'repo');
const dbPath = join(root, 'queue.db');
const legacyDbPath = join(root, 'legacy.db');
mkdirSync(repo, { recursive: true });

function git(args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout || '').trim();
}

for (const args of [
  ['init'],
  ['config', 'user.email', 'orbit-test@example.invalid'],
  ['config', 'user.name', 'Orbit Test'],
]) git(args);

writeFileSync(join(repo, 'cross-node.txt'), 'cross-node history\n');
git(['add', 'cross-node.txt']);
git(['commit', '-m', '[Orbit] Prompt #6539 — mac-node history']);
const crossNodeHash = git(['rev-parse', 'HEAD']);
git(['revert', '--no-edit', crossNodeHash]);
writeFileSync(join(repo, 'cross-node.txt'), 'cross-node history\n');
git(['add', 'cross-node.txt']);
git(['commit', '-m', '[Orbit] Prompt #6539 — recovery re-landing']);
const relandedHash = git(['rev-parse', 'HEAD']);
writeFileSync(join(repo, 'new-binding.txt'), 'new operator binding\n');
git(['add', 'new-binding.txt']);
git(['commit', '-m', '[Orbit] Prompt #6541 — explicit history claim']);
const newBindingHash = git(['rev-parse', 'HEAD']);

const setup = new Database(dbPath);
ensurePromptNumberAssignmentSchema(setup);
setup.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, prompt_number TEXT, status TEXT, metadata TEXT)');
setup.prepare(`
  INSERT INTO prompt_number_assignments
    (assignment_id, project, assigned_number, canonical_number, authority_node_id,
     source_node_id, request_key, state, created_at, orphaned_at, orphan_reason)
  VALUES ('e06f0494', 'orbit', 6539, 6539, 'primary', 'mac-node', 'mac:6539',
          'orphaned', '2026-08-21T00:00:00.000Z', '2026-08-21T01:00:00.000Z',
          'startup recovery found no queue row carrying this assignment id')
`).run();
setup.close();

test.after(() => rmSync(root, { recursive: true, force: true }));

test('git:claim explicitly binds and un-orphans cross-node history', () => {
  const output = [];
  const bound = runPromptNumberClaim({
    argv: [
      '--project', 'orbit',
      '--number', '6539',
      '--bind-commit', crossNodeHash.slice(0, 12),
      '--db', dbPath,
    ],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: line => output.push(line),
  });

  assert.equal(bound.assignmentId, 'e06f0494');
  assert.equal(bound.state, 'assigned');
  assert.equal(bound.orphanedAt, null);
  assert.equal(bound.orphanReason, null);
  assert.equal(bound.boundCommitHash, crossNodeHash);
  assert.match(bound.boundCommitProvenance, /^operator:git:claim --bind-commit/);
  assert.match(bound.boundCommitProvenance, /cleared orphan: startup recovery found no queue row/);
  assert.deepEqual(output, [`#6539 bound to ${crossNodeHash}`]);

  const verify = new Database(dbPath, { readOnly: true });
  const raw = verify.prepare(`
    SELECT state, orphaned_at, orphan_reason, bound_commit_hash, bound_commit_provenance
      FROM prompt_number_assignments WHERE assignment_id = 'e06f0494'
  `).get();
  verify.close();
  assert.equal(raw.state, 'assigned');
  assert.equal(raw.orphaned_at, null);
  assert.equal(raw.orphan_reason, null);
  assert.equal(raw.bound_commit_hash, crossNodeHash);
  assert.match(raw.bound_commit_provenance, /operator:git:claim --bind-commit/);
  const recoveryDb = new Database(dbPath);
  for (let i = 0; i < 10; i++) {
    reconcileUnattachedPromptNumberAssignmentsWithDb(recoveryDb, { sourceNodeId: 'mac-node', authorityNodeId: 'primary' });
    const recovered = recoveryDb.prepare('SELECT state, bound_commit_hash FROM prompt_number_assignments WHERE assignment_id = ?').get('e06f0494');
    assert.equal(recovered.state, 'assigned', 'startup must retain a direct commit binding without a queue row');
    assert.equal(recovered.bound_commit_hash, crossNodeHash);
  }
  recoveryDb.close();
});

test('git:claim rejects a missing commit and a subject for another number', () => {
  assert.throws(() => runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '6540', '--bind-commit', 'b'.repeat(40), '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  }), /does not identify a local commit/);

  assert.throws(() => runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '6540', '--bind-commit', crossNodeHash, '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  }), /does not cite Prompt #6540/);

  const verify = new Database(dbPath, { readOnly: true });
  const row = verify.prepare(`
    SELECT assignment_id FROM prompt_number_assignments
     WHERE project = 'orbit' AND (assigned_number = 6540 OR canonical_number = 6540)
  `).get();
  verify.close();
  assert.equal(row, undefined, 'verification failures never mint or bind an allocation');
});

test('git:claim can mint a new allocation only for the explicit verified commit', () => {
  const created = runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '6541', '--bind-commit', newBindingHash, '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  });
  assert.equal(created.state, 'assigned');
  assert.equal(created.queueRowId, null);
  assert.equal(created.authorityNodeId, 'operator-bind-commit');
  assert.equal(created.sourceNodeId, 'operator-bind-commit');
  assert.equal(created.boundCommitHash, newBindingHash);
  assert.equal(created.boundCommitProvenance, 'operator:git:claim --bind-commit');
});

test('a released orphan (canonical_number cleared) neither blocks nor competes for a reissued number', () => {
  // Shape of orbit #8011 on 2026-10-05: a #8434-released coordinator orphan
  // beside the live out-of-band claim that reissued its number.
  const db = new Database(dbPath);
  const insert = db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at, orphaned_at, orphan_reason)
    VALUES (?, 'orbit', ?, NULL, 'primary', 'primary', ?, 'orphaned',
            '2026-10-04T00:09:50.095Z', '2026-10-04T00:09:50.100Z',
            'coordinator subtask 259 reused an existing active queue entry')
  `);
  insert.run('released-8011', 8011, 'coordinator:8011');
  insert.run('released-8012', 8012, 'coordinator:8012');
  db.close();

  assert.throws(() => runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '8011', '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  }), /Fresh numbers require the live authority/);

  writeFileSync(join(repo, 'released.txt'), 'direct session work\n');
  git(['add', 'released.txt']);
  git(['commit', '-m', '[Orbit] Prompt #8011 — direct session work']);
  const hash = git(['rev-parse', 'HEAD']);
  const bound = runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '8011', '--bind-commit', hash, '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  });
  assert.equal(bound.authorityNodeId, 'operator-bind-commit');
  assert.equal(bound.boundCommitHash, hash);

  writeFileSync(join(repo, 'released.txt'), 'bind without prior claim\n');
  git(['add', 'released.txt']);
  git(['commit', '-m', '[Orbit] Prompt #8012 — bind without prior claim']);
  const minted = runPromptNumberClaim({
    argv: ['--project', 'orbit', '--number', '8012', '--bind-commit', git(['rev-parse', 'HEAD']), '--db', dbPath],
    cwd: repo,
    DatabaseImpl: Database,
    writeOutput: () => {},
  });
  assert.equal(minted.authorityNodeId, 'operator-bind-commit');

  const verify = new Database(dbPath, { readOnly: true });
  const released = verify.prepare(`
    SELECT state, canonical_number, bound_commit_hash, orphan_reason
      FROM prompt_number_assignments WHERE assignment_id IN ('released-8011', 'released-8012')
  `).all();
  verify.close();
  for (const row of released) {
    assert.equal(row.state, 'orphaned', 'released history is never resurrected');
    assert.equal(row.canonical_number, null);
    assert.equal(row.bound_commit_hash, null);
    assert.match(row.orphan_reason, /coordinator subtask 259/);
  }
});

test('the commit-binding columns migrate additively onto an existing ledger', () => {
  const legacy = new Database(legacyDbPath);
  legacy.exec(`
    CREATE TABLE prompt_number_assignments (
      assignment_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      assigned_number INTEGER NOT NULL,
      canonical_number INTEGER,
      authority_node_id TEXT NOT NULL,
      source_node_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('assigned', 'provisional', 'reconciled', 'orphaned')),
      queue_row_id INTEGER,
      created_at TEXT NOT NULL,
      reconciled_at TEXT,
      orphaned_at TEXT,
      orphan_reason TEXT,
      replaces_assignment_id TEXT,
      UNIQUE(authority_node_id, request_key)
    )
  `);
  ensurePromptNumberAssignmentSchema(legacy);
  const columns = new Set(legacy.prepare('PRAGMA table_info(prompt_number_assignments)').all().map(row => row.name));
  legacy.close();
  assert.equal(columns.has('bound_commit_hash'), true);
  assert.equal(columns.has('bound_commit_provenance'), true);
});

test('the executable gate accepts a patch-equivalent recovery re-landing', async () => {
  const errors = [];
  const status = await runPromptNumberPrePushGate({
    refs: ['fixture ref'],
    collectPushedCommits: () => [{
      hash: relandedHash,
      subject: '[Orbit] Prompt #6539 — recovery re-landing',
    }],
    dbPath,
    repoPath: repo,
    loadDatabase: async () => Database,
    gitExec: args => (args[0] === 'branch' ? 'lane-d/ledger-binding' : git(args)),
    writeError: line => errors.push(line),
  });
  assert.equal(status, 0, errors.join('\n'));
});
