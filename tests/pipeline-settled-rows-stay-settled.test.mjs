// A settled row stays settled, whatever verdict it still carries.
//
// 2026-09-13: after the restart that brought in #7413 ("Unify Pipeline status
// authority"), six rows settled in July reappeared on the Pipeline under Verifying
// with "Verified — integrating", running timers and July's "Escalated for deep
// review" text: q10069 #5781, q10091 #5802, q10161 #5877, q10162 #5878, q10168
// #5899 and q10209 orbit-worktree-canary-5910 #5917. Each has status
// `cleared_error` and a leftover saved verdict `evidence_incomplete`.
//
// #7413's classifier projects the verdict before the status, so the verdict made
// the visible status `evidence_incomplete` (section Verifying, age-bypassing), and
// its active-feed SQL checked verdict cases before status cases, so the rows were
// selected from any date. Before #7413 the active feed was status-only and
// `cleared_error` was an explicit settled exclusion. The live queue database holds
// 16 such rows: 6 cleared_error, 8 failed, 2 partial, all 2026-07-23..08-15.
//
// A verdict still projects for a row whose status is not terminal — that is what
// #7413 is for.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { classifyPipelineStatus } from '../src/pipeline-item-contract.js';
import { queueAllActiveRowsSql, queueAllActiveStatusCaseSql } from '../src/queue-all-row-schema.js';

const SETTLED_WITH_LEFTOVER_VERDICT = [
  { id: 10069, prompt: '5781', status: 'cleared_error' },
  { id: 10209, prompt: '5917', status: 'cleared_error' },
  { id: 20001, prompt: '6001', status: 'failed' },
  { id: 20002, prompt: '6002', status: 'partial' },
];

test('a settled status keeps its History section when a leftover verdict says evidence_incomplete', () => {
  for (const { status } of SETTLED_WITH_LEFTOVER_VERDICT) {
    const classification = classifyPipelineStatus({ rawStatus: status, verdict: 'evidence_incomplete', visibleStatus: status });
    assert.equal(classification.section, 'history', `${status} + evidence_incomplete`);
    assert.equal(classification.terminal, true, `${status} stays terminal`);
    assert.equal(classification.ageBypassEligible, false, `${status} stays date-bounded`);
    assert.equal(classification.visibleStatus, status, `${status} is shown as itself`);
  }
  const conflict = classifyPipelineStatus({ rawStatus: 'cleared_error', verdict: 'evidence_conflict', visibleStatus: 'cleared_error' });
  assert.equal(conflict.section, 'history');
});

test('a verdict still projects for a row that has not settled', () => {
  const finalizing = classifyPipelineStatus({ rawStatus: 'finalizing', verdict: 'evidence_incomplete', visibleStatus: 'finalizing' });
  assert.equal(finalizing.section, 'verifying');
  assert.equal(finalizing.visibleStatus, 'evidence_incomplete');
  const running = classifyPipelineStatus({ rawStatus: 'running', verdict: 'shipped', visibleStatus: 'verifying' });
  assert.equal(running.visibleStatus, 'completed');
  assert.equal(running.section, 'history');
  const completed = classifyPipelineStatus({ rawStatus: 'completed', verdict: 'shipped', visibleStatus: 'completed' });
  assert.equal(completed.section, 'history');
});

test('the active feed SQL never selects a settled row by its leftover verdict, and still selects live ones', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, verdict TEXT,
      created_at TEXT, updated_at TEXT, started_at TEXT, completed_at TEXT
    );`);
    const insert = db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, verdict, created_at, updated_at, started_at, completed_at)
      VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?, ?)`);
    const july = '2026-07-24 03:01:55';
    for (const row of SETTLED_WITH_LEFTOVER_VERDICT) insert.run(row.id, row.prompt, row.status, 'evidence_incomplete', july, july, july, july);
    insert.run(30001, '7470', 'finalizing', 'evidence_incomplete', july, july, july, null);
    insert.run(30002, '7471', 'running', null, july, july, july, null);

    const flags = new Map(db.prepare(`SELECT id, ${queueAllActiveStatusCaseSql('status', 'verdict')} AS active FROM prompts`).all()
      .map(row => [Number(row.id), Number(row.active)]));
    for (const { id, status } of SETTLED_WITH_LEFTOVER_VERDICT) {
      assert.equal(flags.get(id), 0, `settled ${status} row q${id} is date-bounded, not age-bypassing`);
    }
    assert.equal(flags.get(30001), 1, 'a live finalizing row with evidence_incomplete stays active');
    assert.equal(flags.get(30002), 1, 'a running row stays active');

    const activeIds = db.prepare(queueAllActiveRowsSql('id, status, created_at', 'verdict')).all().map(row => Number(row.id));
    for (const { id } of SETTLED_WITH_LEFTOVER_VERDICT) assert.equal(activeIds.includes(id), false, `q${id} is not in the active feed`);
    assert.equal(activeIds.includes(30001), true);
    assert.equal(activeIds.includes(30002), true);
  } finally {
    db.close();
  }
});
