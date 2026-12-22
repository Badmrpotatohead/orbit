// #7080 follow-up: absence (MERGED content, no terminal verdict) and
// manual-verdict counts layered on top of the merged/unmerged/undetermined
// tally. Read-only — never writes a verdict or mutates a row.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  auditContentAbsenceAndManualVerdicts,
  runIntegrationContentAudit,
} from '../src/integration-content-audit.js';

const NOW = '2026-09-03T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);

function isoMinusMs(ms) {
  return new Date(NOW_MS - ms).toISOString();
}

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      verdict_rank INTEGER,
      created_at TEXT,
      started_at TEXT,
      updated_at TEXT,
      completed_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT
    );
    CREATE TABLE prompts_archive (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      verdict_rank INTEGER,
      created_at TEXT,
      started_at TEXT,
      updated_at TEXT,
      completed_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT
    );
  `);
  return db;
}

function insertPrompt(db, row) {
  db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, status, verdict, verdict_source, verdict_rank,
      created_at, started_at, updated_at, completed_at,
      integration_content_state
    ) VALUES (@id, @project, @promptNumber, @status, @verdict, @verdictSource, @verdictRank,
      @createdAt, @startedAt, @updatedAt, @completedAt, @integrationContentState)
  `).run({ verdictRank: null, ...row });
}

test('a running row with merged content is counted in the absence bucket', () => {
  const db = createDb();
  try {
    // Still running: no completed_at at all. Started 30 minutes ago, so it
    // must land in the <1h bucket, and it must be counted even though the
    // ordinary candidate query (collectIntegrationContentCandidates) would
    // never select a row with no completed_at.
    insertPrompt(db, {
      id: 1, project: 'orbit', promptNumber: '9001', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(45 * 60 * 1000), startedAt: isoMinusMs(30 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.contentAbsence.count, 1);
    assert.equal(result.contentAbsence.buckets.under_1h, 1);
    assert.equal(result.contentAbsence.buckets['1h_to_6h'], 0);
    assert.equal(result.contentAbsence.rows[0].status, 'running');
    assert.equal(result.contentAbsence.rows[0].queueRowId, 1);
    assert.equal(result.manualVerdict.count, 0);

    const before = db.prepare('SELECT status, verdict FROM prompts WHERE id = 1').get();
    assert.deepEqual(before, { status: 'running', verdict: null }, 'read-only: row must be untouched');
  } finally {
    db.close();
  }
});

test('an older running row with merged content lands in the >24h bucket', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 2, project: 'orbit', promptNumber: '9002', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(30 * 60 * 60 * 1000), startedAt: isoMinusMs(29 * 60 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, {
      project: 'orbit', now: () => NOW, windowMs: 40 * 60 * 60 * 1000,
    });
    assert.equal(result.contentAbsence.count, 1);
    assert.equal(result.contentAbsence.buckets.over_24h, 1);
  } finally {
    db.close();
  }
});

test('a shipped row with verdict_source manual is counted in manualVerdict, not absence', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 3, project: 'orbit', promptNumber: '9003', status: 'completed',
      verdict: 'shipped', verdictSource: 'manual',
      createdAt: isoMinusMs(6 * 60 * 60 * 1000), startedAt: isoMinusMs(6 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(2 * 60 * 60 * 1000), completedAt: isoMinusMs(2 * 60 * 60 * 1000),
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.manualVerdict.count, 1);
    assert.equal(result.manualVerdict.rows[0].queueRowId, 3);
    assert.equal(result.contentAbsence.count, 0, 'a terminal verdict removes the row from the absence count');
  } finally {
    db.close();
  }
});

test('a shipped row with a non-manual verdict_source is counted in neither', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 4, project: 'orbit', promptNumber: '9004', status: 'completed',
      verdict: 'shipped', verdictSource: 'agent_report',
      createdAt: isoMinusMs(6 * 60 * 60 * 1000), startedAt: isoMinusMs(6 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(2 * 60 * 60 * 1000), completedAt: isoMinusMs(2 * 60 * 60 * 1000),
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.manualVerdict.count, 0);
    assert.equal(result.contentAbsence.count, 0);
    assert.equal(result.populationCount, 1);
  } finally {
    db.close();
  }
});

test('share is a fraction of the window population, and rows outside the project or window are excluded', () => {
  const db = createDb();
  try {
    // In-window, in-project, absent verdict: counted.
    insertPrompt(db, {
      id: 5, project: 'orbit', promptNumber: '9005', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(10 * 60 * 1000), startedAt: isoMinusMs(10 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });
    // In-window, in-project, terminal verdict: not counted as absence, still
    // in the population denominator.
    insertPrompt(db, {
      id: 6, project: 'orbit', promptNumber: '9006', status: 'completed',
      verdict: 'shipped', verdictSource: 'inferred',
      createdAt: isoMinusMs(20 * 60 * 1000), startedAt: isoMinusMs(20 * 60 * 1000),
      updatedAt: isoMinusMs(15 * 60 * 1000), completedAt: isoMinusMs(15 * 60 * 1000),
      integrationContentState: 'merged',
    });
    // Wrong project: excluded entirely.
    insertPrompt(db, {
      id: 7, project: 'other-project', promptNumber: '9007', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(5 * 60 * 1000), startedAt: isoMinusMs(5 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });
    // Outside the audit window entirely (created and, if ever completed,
    // would have completed long before the window too): excluded from the
    // population.
    insertPrompt(db, {
      id: 8, project: 'orbit', promptNumber: '9008', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(30 * 24 * 60 * 60 * 1000), startedAt: isoMinusMs(30 * 24 * 60 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });

    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.populationCount, 2, 'only in-project, in-window rows count toward the population');
    assert.equal(result.contentAbsence.count, 1);
    assert.equal(result.contentAbsence.share, 0.5);
  } finally {
    db.close();
  }
});

test('runIntegrationContentAudit surfaces contentAbsence and manualVerdict alongside the merge tally, without touching any row', async () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 9, project: 'orbit', promptNumber: '9009', status: 'running',
      verdict: null, verdictSource: null,
      createdAt: isoMinusMs(10 * 60 * 1000), startedAt: isoMinusMs(10 * 60 * 1000),
      updatedAt: null, completedAt: null,
      integrationContentState: 'merged',
    });
    insertPrompt(db, {
      id: 10, project: 'orbit', promptNumber: '9010', status: 'completed',
      verdict: 'shipped', verdictSource: 'manual',
      createdAt: isoMinusMs(6 * 60 * 60 * 1000), startedAt: isoMinusMs(6 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(2 * 60 * 60 * 1000), completedAt: isoMinusMs(2 * 60 * 60 * 1000),
      integrationContentState: 'merged',
    });
    const beforeRows = db.prepare('SELECT id, status, verdict FROM prompts ORDER BY id').all();

    const result = await runIntegrationContentAudit({
      db, projects: {}, project: 'orbit', rowIds: [], limit: 0,
      force: false, persist: false, now: () => NOW,
    });

    assert.ok(result.contentAbsence, 'contentAbsence is present on the audit output');
    assert.ok(result.manualVerdict, 'manualVerdict is present on the audit output');
    assert.equal(result.contentAbsence.count, 1);
    assert.equal(result.contentAbsence.buckets.under_1h, 1);
    assert.equal(result.manualVerdict.count, 1);
    assert.equal(result.auditWindow.populationCount, 2);

    assert.deepEqual(db.prepare('SELECT id, status, verdict FROM prompts ORDER BY id').all(), beforeRows,
      'the absence/manual audit must never rewrite status or verdict');
  } finally {
    db.close();
  }
});

// verdict_source alone cannot distinguish an observed git fact from a
// guessed classifier outcome: CANONICAL_SOURCE_TO_LEGACY_SOURCE in queue.js
// collapses every git-evidence source down to the legacy 'inferred' string.
// verdict_rank is the only signal that separates them.
test('verdict_source "inferred" with verdict_rank 44 lands in the git_evidence provenance bucket, not guessed', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 11, project: 'orbit', promptNumber: '9011', status: 'completed',
      verdict: 'failed', verdictSource: 'inferred', verdictRank: 44,
      createdAt: isoMinusMs(3 * 60 * 60 * 1000), startedAt: isoMinusMs(3 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(60 * 60 * 1000), completedAt: isoMinusMs(60 * 60 * 1000),
      integrationContentState: 'unmerged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.verdictProvenance.buckets.git_evidence, 1);
    assert.equal(result.verdictProvenance.buckets.guessed, 0);
    assert.equal(result.verdictProvenance.buckets.manual, 0);
    assert.equal(result.manualVerdict.count, 0, 'an inferred git-evidence verdict is not manual');
  } finally {
    db.close();
  }
});

test('verdict_source "inferred" with verdict_rank 10 (classifier) lands in the guessed provenance bucket', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 12, project: 'orbit', promptNumber: '9012', status: 'completed',
      verdict: 'shipped', verdictSource: 'inferred', verdictRank: 10,
      createdAt: isoMinusMs(3 * 60 * 60 * 1000), startedAt: isoMinusMs(3 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(60 * 60 * 1000), completedAt: isoMinusMs(60 * 60 * 1000),
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.verdictProvenance.buckets.guessed, 1);
    assert.equal(result.verdictProvenance.buckets.git_evidence, 0);
    assert.equal(result.verdictProvenance.buckets.manual, 0);
  } finally {
    db.close();
  }
});

test('verdict_rank 50 is counted as manual in provenance and manualVerdict even without verdict_source manual', () => {
  const db = createDb();
  try {
    insertPrompt(db, {
      id: 13, project: 'orbit', promptNumber: '9013', status: 'completed',
      verdict: 'shipped', verdictSource: 'inferred', verdictRank: 50,
      createdAt: isoMinusMs(3 * 60 * 60 * 1000), startedAt: isoMinusMs(3 * 60 * 60 * 1000),
      updatedAt: isoMinusMs(60 * 60 * 1000), completedAt: isoMinusMs(60 * 60 * 1000),
      integrationContentState: 'merged',
    });
    const result = auditContentAbsenceAndManualVerdicts(db, { project: 'orbit', now: () => NOW });
    assert.equal(result.verdictProvenance.buckets.manual, 1);
    assert.equal(result.manualVerdict.count, 1);
  } finally {
    db.close();
  }
});
