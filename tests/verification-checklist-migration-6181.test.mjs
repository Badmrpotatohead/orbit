import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  migrateStoredVerificationChecklists,
  runQueueDatabaseStartupMaintenance,
} from '../src/queue-db-maintenance.js';
import { normalizePreContractVerificationTerminalReason } from '../src/completion-report-integrity.js';

const CHECKLIST_ITEMS = [
  'Queue row is present',
  'Stored terminal reason is readable',
  'Verification status is classified',
  'Legitimate NOT-RUN answers survive',
  'Already-correct rows are unchanged',
  'No destructive SQL is used',
  'Card rendering remains stable',
];

function reason(checklist, extraEvidence = {}) {
  return JSON.stringify({
    state: 'VERIFICATION_UNREPORTED',
    evidence: {
      canonicalVerdict: { terminalState: 'SHIPPED' },
      verificationChecklist: checklist,
      ...extraEvidence,
    },
  });
}

function checklist(status, evidence, answered = false) {
  return { item: 'verification item', status, evidence, answered };
}

function buildDatabase() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      status TEXT,
      started_at TEXT,
      completed_at TEXT,
      report_seen_at TEXT,
      report_status TEXT,
      commit_verified_hash TEXT,
      terminal_reason TEXT
    );
  `);

  db.prepare(`
    INSERT INTO prompts
      (id, status, started_at, report_seen_at, report_status, commit_verified_hash, terminal_reason)
    VALUES (?, 'completed', ?, '2026-08-10T12:00:00.000Z', 'Shipped', 'abcdef1', ?)
  `).run(561, '2026-08-09 18:44:35', reason(CHECKLIST_ITEMS.map(item => ({
    item,
    status: 'not-run',
    evidence: 'No outcome reported',
    answered: true,
  }))));

  for (const id of [562, 563, 564]) {
    db.prepare(`
      INSERT INTO prompts (id, terminal_reason)
      VALUES (?, ?)
    `).run(id, reason([checklist('unreported', 'No outcome reported', false)]));
  }

  db.prepare(`
    INSERT INTO prompts (id, terminal_reason)
    VALUES (?, ?)
  `).run(565, reason([checklist('not-run', 'device lab unavailable', true)]));

  db.prepare(`
    INSERT INTO prompts (id, status, started_at, report_seen_at, report_status, commit_verified_hash, terminal_reason)
    VALUES (?, 'completed', '2026-08-09 18:44:35', '2026-08-10T12:00:00.000Z', 'Shipped', 'abcdef1', ?)
  `).run(566, reason([checklist('not-run', 'device lab unavailable', true)]));

  return db;
}

test('#6181 migrates only the stored unanswered checklist pairing', () => {
  const db = buildDatabase();
  try {
    const before = db.prepare('SELECT id, terminal_reason FROM prompts ORDER BY id').all();
    const beforeById = new Map(before.map(row => [row.id, row.terminal_reason]));

    const result = runQueueDatabaseStartupMaintenance(db, { log: () => {} });
    assert.deepEqual(result.verificationChecklists, {
      checklistRows: 1,
      checklistEntries: 7,
      total: 1,
    });
    assert.deepEqual(result.verificationContracts, {
      checklistRows: 1,
      preContractRows: 0,
      total: 1,
    });

    const stored561 = JSON.parse(db.prepare('SELECT terminal_reason FROM prompts WHERE id = 561').get().terminal_reason);
    assert.deepEqual(
      stored561.evidence.verificationChecklist.map(item => item.status),
      Array(7).fill('unreported'),
    );
    assert.deepEqual(
      stored561.evidence.verificationChecklist.map(item => item.evidence),
      Array(7).fill('No outcome reported'),
    );

    const rows = db.prepare('SELECT id, terminal_reason FROM prompts ORDER BY id').all();
    assert.equal(rows.some(row => {
      const items = JSON.parse(row.terminal_reason).evidence?.verificationChecklist || [];
      return items.some(item => item.status === 'not-run' && item.evidence === 'No outcome reported');
    }), false);

    for (const id of [562, 563, 564, 565, 566]) {
      assert.equal(
        db.prepare('SELECT terminal_reason FROM prompts WHERE id = ?').get(id).terminal_reason,
        beforeById.get(id),
        `q${id} should be byte-for-byte unchanged`,
      );
    }

    assert.deepEqual(
      rows.map(row => row.id),
      before.map(row => row.id),
      'the migration must not delete prompt rows',
    );

    const unMigrated = db.prepare('SELECT * FROM prompts WHERE id = 566').get();
    const normalized = normalizePreContractVerificationTerminalReason(unMigrated);
    assert.equal(normalized.state, 'SHIPPED');
    assert.equal(JSON.parse(unMigrated.terminal_reason).evidence.verificationChecklist[0].status, 'not-run');
  } finally {
    db.close();
  }
});

test('#6181 migration is idempotent and contains no destructive table operation', () => {
  const db = buildDatabase();
  try {
    const first = migrateStoredVerificationChecklists(db);
    const second = migrateStoredVerificationChecklists(db);
    assert.deepEqual(first, { checklistRows: 1, checklistEntries: 7, total: 1 });
    assert.deepEqual(second, { checklistRows: 0, checklistEntries: 0, total: 0 });
    assert.deepEqual(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prompts'").all(),
      [{ name: 'prompts' }],
    );
  } finally {
    db.close();
  }
});
