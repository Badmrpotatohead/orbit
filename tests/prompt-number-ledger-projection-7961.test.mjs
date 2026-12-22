// #7961 — a read-only audit may not open the live queue database, so the
// pre-push ledger gate refused its commit ("queue ledger is unavailable").
// The sanctioned path: whoever may read the ledger exports a scoped projection
// through the gate's own snapshot read, and the gate validates against that
// projection without opening queue.db. Every missing, stale, tampered or
// uncovered projection still refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from './helpers/sqlite.mjs';
import {
  exportPromptNumberLedgerProjection,
  runPromptNumberPrePushGate,
} from '../scripts/prompt-number-pre-push-gate.mjs';
import { promptNumberLedgerProjectionDigest } from '../src/prompt-number-ledger-projection.js';

const AUDIT_HASH = 'a'.repeat(40);
const NOW = new Date('2026-10-05T12:00:00.000Z');

function fixtureLedger() {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-ledger-projection-7961-'));
  const dbPath = join(directory, 'queue.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, metadata TEXT,
      coordinator_id INTEGER);
    CREATE TABLE subtasks (id INTEGER PRIMARY KEY, queue_entry_id INTEGER);
    CREATE TABLE prompt_number_assignments (
      assignment_id TEXT PRIMARY KEY, project TEXT NOT NULL, assigned_number INTEGER NOT NULL,
      canonical_number INTEGER, authority_node_id TEXT NOT NULL, source_node_id TEXT NOT NULL,
      request_key TEXT NOT NULL, state TEXT NOT NULL, queue_row_id INTEGER, created_at TEXT NOT NULL,
      orphan_reason TEXT, bound_commit_hash TEXT, bound_commit_provenance TEXT, number_label TEXT);
  `);
  const assign = db.prepare(`INSERT INTO prompt_number_assignments
    (assignment_id, project, assigned_number, canonical_number, authority_node_id, source_node_id,
     request_key, state, queue_row_id, created_at, number_label)
    VALUES (?, 'orbit', ?, ?, 'chrispc', 'chrispc', ?, 'assigned', ?, '2026-10-05T00:00:00Z', ?)`);
  // #7961: the audit's own allocation, its queue row already completed.
  db.prepare("INSERT INTO prompts VALUES (12700, 'orbit', '7961', 'completed', '{}', NULL)").run();
  assign.run('a-7961', 7961, 7961, 'queue:7961', 12700, null);
  // #7962: allocated to someone else's live row.
  db.prepare("INSERT INTO prompts VALUES (12701, 'orbit', '7962', 'pending_approval', '{}', NULL)").run();
  assign.run('a-7962', 7962, 7962, 'queue:7962', 12701, null);
  // Unrelated rows a scoped projection must leave out.
  db.prepare("INSERT INTO prompts VALUES (12702, 'orbit', '8000', 'completed', '{}', NULL)").run();
  assign.run('a-8000', 8000, 8000, 'queue:8000', 12702, null);
  db.close();
  return { directory, dbPath };
}

function gateOptions(number, projectionPath, overrides = {}) {
  const errors = [];
  return {
    errors,
    options: {
      refs: [`refs/heads/master ${AUDIT_HASH} refs/heads/master ${'0'.repeat(40)}`],
      collectPushedCommits: () => [{ hash: AUDIT_HASH, subject: `[Orbit] Prompt #${number} — read-only audit` }],
      // A projection push must never load SQLite or touch the queue path.
      loadDatabase: async () => { throw new Error('queue.db must not be opened when a projection is supplied'); },
      dbPath: join(tmpdir(), 'orbit-7961-publication-empty', 'queue.db'),
      gitExec: args => (args[0] === 'branch' ? 'audit/7961' : ''),
      findPatchEquivalentPairs: async () => new Set(),
      writeError: line => errors.push(line),
      projectionPath,
      now: NOW,
      ...overrides,
    },
  };
}

async function exportFixture(numbers) {
  const { directory, dbPath } = fixtureLedger();
  const outPath = join(directory, 'ledger-projection.json');
  const projection = await exportPromptNumberLedgerProjection({
    dbPath, outPath, numbers, loadDatabase: async () => Database, now: NOW,
  });
  return { directory, outPath, projection };
}

test('#7961 exporter writes only the scoped ledger rows, from a snapshot copy', async () => {
  const { directory, outPath, projection } = await exportFixture(['7961']);
  try {
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.deepEqual(written, projection);
    assert.deepEqual(written.numbers, ['7961']);
    assert.deepEqual(written.assignments.map(row => row.assignment_id), ['a-7961']);
    assert.deepEqual(written.promptRows.map(row => row.id), [12700]);
    assert.deepEqual(written.absentQueueRowIds, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('#7961 the gate accepts an authoritative projection without opening queue.db', async () => {
  const { directory, outPath } = await exportFixture(['7961']);
  try {
    const { errors, options } = gateOptions('7961', outPath);
    assert.equal(await runPromptNumberPrePushGate(options), 0, errors.join('\n'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('#7961 without a projection an empty config dir still refuses', async () => {
  const { errors, options } = gateOptions('7961', null);
  assert.equal(await runPromptNumberPrePushGate(options), 1);
  assert.match(errors.join('\n'), /queue ledger is unavailable/);
});

test('#7961 a projection still enforces ownership policy for covered numbers', async () => {
  const { directory, outPath } = await exportFixture(['7962', '7963']);
  try {
    const live = gateOptions('7962', outPath);
    assert.equal(await runPromptNumberPrePushGate(live.options), 1);
    assert.match(live.errors.join('\n'), /allocated to q12701 \(pending_approval\)/);

    const unminted = gateOptions('7963', outPath);
    assert.equal(await runPromptNumberPrePushGate(unminted.options), 1);
    assert.match(unminted.errors.join('\n'), /#7963 has no ledger allocation/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('#7961 refuses missing, uncovered, stale, tampered and incomplete projections', async () => {
  const { directory, outPath, projection } = await exportFixture(['7961']);
  const write = (name, value) => {
    const path = join(directory, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const refuse = async (number, path, pattern, overrides) => {
    const { errors, options } = gateOptions(number, path, overrides);
    assert.equal(await runPromptNumberPrePushGate(options), 1, `${path} must refuse`);
    assert.match(errors.join('\n'), pattern);
  };
  try {
    await refuse('7961', join(directory, 'missing.json'), /ledger projection is unavailable/);
    await refuse('8000', outPath, /does not cover prompt #8000/);
    await refuse('7961a', outPath, /no ledger allocation/);
    await refuse('7961', outPath, /older than 24h/, { now: new Date(NOW.getTime() + 25 * 3600 * 1000) });
    await refuse('7961', outPath, /in the future/, { now: new Date(NOW.getTime() - 3600 * 1000) });

    // A fabricated assignment for an uncovered number fails the digest check.
    const fabricated = {
      ...projection,
      assignments: [...projection.assignments, { ...projection.assignments[0], assignment_id: 'forged', assigned_number: 8000, canonical_number: 8000, source_node_id: 'out-of-band', queue_row_id: null }],
    };
    await refuse('7961', write('fabricated.json', fabricated), /digest does not match/);

    // Even a re-digested projection cannot hide a referenced queue row.
    const body = { numbers: projection.numbers, assignments: projection.assignments, promptRows: [], absentQueueRowIds: [] };
    await refuse('7961', write('incomplete.json', { ...projection, ...body, digest: promptNumberLedgerProjectionDigest(body) }), /omits queue row\(s\) q12700/);

    await refuse('7961', write('wrong-kind.json', { ...projection, kind: 'queue-dump' }), /kind must be/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('#7961 the pre-push hook forwards ORBIT_PROMPT_LEDGER_PROJECTION to the gate', () => {
  const hook = readFileSync(new URL('../.githooks/pre-push', import.meta.url), 'utf8');
  assert.match(
    hook,
    /prompt-number-pre-push-gate\.mjs --refs-file "\$REFS_FILE" --db "\$LEDGER_SOURCE_DIR\/queue\.db" \$\{ORBIT_PROMPT_LEDGER_PROJECTION:\+--ledger-projection "\$ORBIT_PROMPT_LEDGER_PROJECTION"\}/,
  );
});
