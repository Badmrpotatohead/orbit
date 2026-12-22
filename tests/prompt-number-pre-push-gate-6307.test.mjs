import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundCommitPairsForPromptNumberPush,
  validatePromptNumberPush,
} from '../src/prompt-number-push-gate.js';
import { runPromptNumberPrePushGate } from '../scripts/prompt-number-pre-push-gate.mjs';

const subject = number => `[Orbit] Prompt #${number} — test work`;
const assignment = (number, queueRowId = null, sourceNodeId = 'primary') => ({
  assignment_id: `a-${number}`, canonical_number: number, queue_row_id: queueRowId,
  source_node_id: sourceNodeId, state: 'assigned',
});

test('#8529 exact explicit bindings survive legacy startup-orphaned state', () => {
  const hash = 'a'.repeat(40);
  const bound = { ...assignment(8528), state: 'orphaned', bound_commit_hash: hash };
  const args = { commits: [{ hash, subject: subject(8528) }], assignments: [bound] };
  assert.deepEqual(validatePromptNumberPush(args), []);
  assert.equal(validatePromptNumberPush({ ...args, commits: [{ hash: 'b'.repeat(40), subject: subject(8528) }] })[0].kind, 'bound-to-other-work');
  assert.notDeepEqual(validatePromptNumberPush({ ...args, assignments: [{ ...bound, canonical_number: null, assigned_number: 8528, bound_commit_hash: null }] }), []);
});

test('#6307 blocks an unminted tagged commit and permits one-command out-of-band claims', () => {
  assert.equal(validatePromptNumberPush({ commits: [{ subject: subject(6307) }] })[0]?.kind, 'unminted');
  assert.deepEqual(validatePromptNumberPush({ commits: [{ subject: subject(6307) }], assignments: [assignment(6307, null, 'out-of-band')] }), []);
});

test('#6307 blocks a number allocated to another pending queue row and names it', () => {
  const failures = validatePromptNumberPush({
    commits: [{ subject: subject(6298) }], assignments: [assignment(6298, 10488)],
    promptRows: [{ id: 10488, status: 'pending_approval', metadata: '{}' }], branch: 'external/manual',
  });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, 'allocated-to-live-row');
  assert.match(failures[0].message, /q10488 \(pending_approval\)/);
});

test('a live queue allocation accepts its recorded commit-attribution run branch', () => {
  const commits = [{ subject: subject(6838) }];
  const assignments = [assignment(6838, 11275)];
  const promptRows = [{
    id: 11275,
    status: 'pending_approval',
    metadata: JSON.stringify({ commitAttributionRecord: { runBranch: 'run/q11275' } }),
  }];

  assert.deepEqual(validatePromptNumberPush({
    commits,
    assignments,
    promptRows,
    branch: 'run/q11275',
  }), []);
  assert.equal(validatePromptNumberPush({
    commits,
    assignments,
    promptRows,
    branch: 'run/q-other',
  })[0]?.kind, 'allocated-to-live-row');
});

test('#6307 leaves ordinary untagged commits alone', () => {
  assert.deepEqual(validatePromptNumberPush({ commits: [{ subject: 'fix: ordinary maintenance' }] }), []);
});

test('an orphaned cross-node assignment passes only after an explicit commit binding', () => {
  const hash = 'a'.repeat(40);
  const orphaned = {
    ...assignment(6539),
    project: 'orbit',
    state: 'orphaned',
    orphaned_at: '2026-08-21T00:00:00.000Z',
    orphan_reason: 'startup recovery found no queue row carrying this assignment id',
  };
  const commit = { hash, subject: subject(6539) };

  const before = validatePromptNumberPush({ commits: [commit], assignments: [orphaned] });
  assert.equal(before[0]?.kind, 'orphaned-unbound');
  assert.match(
    before[0]?.message || '',
    /npm run git:claim -- --project orbit --number 6539 --bind-commit a{40}/,
  );

  const bound = {
    ...orphaned,
    state: 'assigned',
    orphaned_at: null,
    orphan_reason: null,
    bound_commit_hash: hash,
    bound_commit_provenance: 'operator:git:claim --bind-commit',
  };
  assert.deepEqual(validatePromptNumberPush({ commits: [commit], assignments: [bound] }), []);

  const relanded = { hash: 'b'.repeat(40), subject: subject(6539) };
  assert.equal(
    validatePromptNumberPush({ commits: [relanded], assignments: [bound] })[0]?.kind,
    'bound-to-other-work',
    'a different hash remains blocked without patch-equivalence proof',
  );
  assert.deepEqual(validatePromptNumberPush({
    commits: [relanded],
    assignments: [bound],
    patchEquivalent: (left, right) => left === relanded.hash && right === hash,
  }), []);
});

test('a suffixed prompt uses its base allocation only when the exact queue row owns the suffix', () => {
  const base = assignment(6450, 10685);
  assert.deepEqual(validatePromptNumberPush({
    commits: [{ subject: subject('6450a') }],
    assignments: [base],
    promptRows: [{ id: 10685, prompt_number: '6450a', status: 'partial', metadata: '{}' }],
  }), []);

  const failures = validatePromptNumberPush({
    commits: [{ subject: subject('6450a') }],
    assignments: [base],
    promptRows: [{ id: 10685, prompt_number: '6450b', status: 'partial', metadata: '{}' }],
  });
  assert.equal(failures[0]?.kind, 'unminted');
});

test('a bare prompt commit accepts only its explicitly bound same-base collision suffix', () => {
  const boundHash = 'a'.repeat(40);
  const otherHash = 'b'.repeat(40);
  const relandedHash = 'c'.repeat(40);
  const liveBase = { ...assignment(6848, 11289), project: 'orbit' };
  const collisionAlias = {
    ...assignment(6848),
    assignment_id: 'a-6848a',
    number_label: '6848a',
    project: 'orbit',
    source_node_id: 'out-of-band',
    request_key: 'out-of-band:orbit:6848a',
    bound_commit_hash: boundHash,
    bound_commit_provenance: 'operator:git:claim --bind-commit',
  };
  const promptRows = [{ id: 11289, prompt_number: '6848', status: 'partial', metadata: '{}' }];

  assert.deepEqual(validatePromptNumberPush({
    commits: [{ hash: boundHash, subject: subject(6848) }],
    assignments: [liveBase, collisionAlias],
    promptRows,
  }), []);

  const unrelatedFailure = validatePromptNumberPush({
    commits: [{ hash: otherHash, subject: subject(6848) }],
    assignments: [liveBase, collisionAlias],
    promptRows,
  })[0];
  assert.equal(
    unrelatedFailure?.kind,
    'bound-to-collision-lineage',
    'terminal evidence for the occupied bare row must not override the explicit collision binding',
  );
  assert.match(unrelatedFailure?.message || '', /#6848a.+a{40}.+not this work/i);

  assert.deepEqual(boundCommitPairsForPromptNumberPush({
    commits: [{ hash: relandedHash, subject: subject(6848) }],
    assignments: [liveBase, collisionAlias],
  }), [{ leftCommit: relandedHash, rightCommit: boundHash }]);
  assert.deepEqual(validatePromptNumberPush({
    commits: [{ hash: relandedHash, subject: subject(6848) }],
    assignments: [liveBase, collisionAlias],
    promptRows,
    patchEquivalent: (left, right) => left === relandedHash && right === boundHash,
  }), []);
});

test('a collision suffix cannot authorize a bare commit across project or queue ownership', () => {
  const hash = 'd'.repeat(40);
  const liveBase = { ...assignment(6848, 11289), project: 'orbit' };
  const alias = {
    ...assignment(6848),
    assignment_id: 'a-6848a',
    number_label: '6848a',
    project: 'another-project',
    source_node_id: 'out-of-band',
    request_key: 'out-of-band:another-project:6848a',
    bound_commit_hash: hash,
  };
  const promptRows = [{ id: 11289, prompt_number: '6848', status: 'running', metadata: '{}' }];
  const validate = suffixAssignment => validatePromptNumberPush({
    commits: [{ hash, subject: subject(6848) }],
    assignments: [liveBase, suffixAssignment],
    promptRows,
  });

  assert.equal(validate(alias)[0]?.kind, 'allocated-to-live-row');
  assert.equal(validate({ ...alias, project: 'orbit', queue_row_id: 12000 })[0]?.kind, 'allocated-to-live-row');
  assert.equal(validate({ ...alias, project: 'orbit', queue_row_id: '' })[0]?.kind, 'allocated-to-live-row');
  assert.equal(validate({ ...alias, project: 'orbit', source_node_id: 'primary', request_key: 'queue:12000' })[0]?.kind, 'allocated-to-live-row');

  const wrongAllocationBase = { ...liveBase, canonical_number: 9999, number_label: '6848' };
  assert.equal(validatePromptNumberPush({
    commits: [{ hash, subject: subject(6848) }],
    assignments: [wrongAllocationBase, { ...alias, project: 'orbit' }],
    promptRows,
  })[0]?.kind, 'allocated-to-live-row');
});

test('the executable gate reports an ABI failure with the Electron remedy and remains closed', async () => {
  const abiError = new Error(
    'The module was compiled against a different Node.js version using NODE_MODULE_VERSION 130; this Node.js requires NODE_MODULE_VERSION 127.',
  );
  const output = [];
  const status = await runPromptNumberPrePushGate({
    refs: ['fixture ref'],
    collectPushedCommits: () => [{ subject: subject(6307) }],
    dbPath: 'package.json',
    loadDatabase: async () => class DatabaseWithAbiMismatch {
      constructor() { throw abiError; }
    },
    writeError: line => output.push(line),
  });

  assert.equal(status, 1);
  assert.match(output.join('\n'), /NODE_MODULE_VERSION 130/);
  assert.match(output.join('\n'), /run-electron-node-script\.mjs scripts\/prompt-number-pre-push-gate\.mjs/i);
});

test('#7921b the ledger gate opens only a disposable readonly copy of a live-shaped queue database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-live-ledger-'));
  const liveDb = join(directory, 'queue.db');
  const original = 'live-shaped-ledger-bytes';
  writeFileSync(liveDb, original, 'utf8');
  const opened = [];
  try {
    class ReadOnlyLedger {
      constructor(path, options) { opened.push({ path, options }); }
      async backup(destination) { writeFileSync(destination, original, 'utf8'); }
      prepare(sql) {
        return {
          get: () => sql.includes('sqlite_schema') ? { present: 1 } : undefined,
          all: () => [],
        };
      }
      close() {}
    }
    const status = await runPromptNumberPrePushGate({
      refs: ['fixture ref'],
      collectPushedCommits: () => [{ subject: 'ordinary untagged commit' }],
      dbPath: liveDb,
      loadDatabase: async () => ReadOnlyLedger,
      gitExec: () => 'run/q7921b',
      findPatchEquivalentPairs: async () => new Set(),
    });
    assert.equal(status, 0);
    assert.equal(opened.length, 2);
    assert.equal(opened[0].path, liveDb, 'the live queue is opened only for the snapshot');
    assert.equal(opened[0].options.readonly, true);
    assert.equal(opened[0].options.fileMustExist, true);
    assert.notEqual(opened[1].path, liveDb, 'the gate reads the disposable snapshot copy');
    assert.equal(opened[1].options.readonly, true);
    assert.equal(opened[1].options.fileMustExist, true);
    assert.equal(readFileSync(liveDb, 'utf8'), original, 'the gate cannot mutate the live ledger');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
