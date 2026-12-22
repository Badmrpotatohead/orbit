import assert from 'node:assert/strict';
import test from 'node:test';

import { buildNeedsYouInventory } from '../src/needs-you.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

function row(id, status, extra = {}) {
  const promptNumber = String(68_600 + id);
  return {
    id,
    project: 'orbit',
    status,
    prompt_number: promptNumber,
    content: `[orbit] Prompt #${promptNumber} -- dependency-index fixture`,
    created_at: '2026-08-30T00:00:00.000Z',
    ...extra,
  };
}

function naiveDependencyTokens(candidate) {
  const raw = String(candidate.depends_on || '').trim()
    || String(candidate.content || '').split(/\r?\n/).slice(0, 10)
      .find(line => /^\s*depends_on\s*:/i.test(line))
      ?.replace(/^\s*depends_on\s*:\s*/i, '') || '';
  return raw.split(',').map(token => token.trim()).map(token => {
    const match = token.match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?([0-9]+(?:[a-z]+|~[0-9]+)?)/i);
    return match ? {
      project: match[1]?.toLowerCase() || String(candidate.project || '').toLowerCase(),
      number: match[2].toLowerCase(),
    } : null;
  }).filter(Boolean);
}

function naiveTerminalDependencyFacts(rows) {
  const terminalStatuses = new Set(['failed', 'superseded', 'cancelled']);
  return rows.filter(parent => terminalStatuses.has(String(parent.status || '').toLowerCase())).map(parent => {
    const project = String(parent.project || '').toLowerCase();
    const promptNumber = String(parent.authoritative_prompt_number || parent.prompt_number || '').toLowerCase();
    const dependentQueueRowIds = rows.filter(candidate => (
      String(candidate.status || '').toLowerCase() === 'waiting'
      && naiveDependencyTokens(candidate).some(dependency => dependency.project === project && dependency.number === promptNumber)
    )).map(candidate => Number(candidate.id));
    return { queueRowId: Number(parent.id), parentStatus: String(parent.status).toLowerCase(), dependentQueueRowIds };
  }).filter(fact => fact.dependentQueueRowIds.length > 0);
}

test('#6860 dependency index produces the same terminal dependency entries as the naive parent-by-candidate scan', () => {
  const failedParent = row(1, 'failed');
  const cancelledParent = row(2, 'cancelled');
  const rows = [
    failedParent,
    cancelledParent,
    row(3, 'waiting', { depends_on: `#${failedParent.prompt_number}` }),
    row(4, 'waiting', { content: `[orbit] Prompt #68604 -- dependent\ndepends_on: orbit #${failedParent.prompt_number}, #${failedParent.prompt_number}` }),
    row(5, 'waiting', { depends_on: `orbit#${cancelledParent.prompt_number}` }),
    row(6, 'waiting', { depends_on: '#999999' }),
    row(7, 'running', { depends_on: `#${failedParent.prompt_number}` }),
  ];

  const indexedFacts = buildNeedsYouInventory({ rows }).needsYou
    .filter(entry => entry.kind === 'failed_dependency_decision')
    .map(entry => ({
      queueRowId: entry.queueRowId,
      parentStatus: entry.technicalDetails.metadata.parentStatus,
      dependentQueueRowIds: entry.technicalDetails.metadata.dependentQueueRowIds,
    }));

  assert.deepEqual(indexedFacts, naiveTerminalDependencyFacts(rows));
});

test('#6860 Needs You snapshot excludes settled history while retaining named terminal parents of waiting rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, authoritative_prompt_number TEXT,
    status TEXT, metadata TEXT, error TEXT, terminal_reason TEXT, needs_input_question TEXT,
    next_recheck_at TEXT, integrated_commit_hash TEXT, integration_push_state TEXT,
    push_confirmed_at TEXT, push_error TEXT, push_result TEXT, commit_verified_hash TEXT,
    reported_commit_hash TEXT, verdict_source TEXT, report_summary TEXT, report_seen_at TEXT,
    report_status TEXT, completed_at TEXT, started_at TEXT, created_at TEXT, updated_at TEXT,
    depends_on TEXT, run_commit_hash TEXT, content TEXT
  )`);
  const add = db.prepare('INSERT INTO prompts (id, project, prompt_number, status, depends_on, completed_at) VALUES (?, ?, ?, ?, ?, ?)');
  add.run(1, 'orbit', '68601', 'failed', null, '2026-01-01T00:00:00.000Z');
  add.run(2, 'orbit', '68602', 'waiting', '#68601', null);
  add.run(3, 'orbit', '68603', 'completed', null, '2020-01-01T00:00:00.000Z');

  const snapshot = createQueueAllDbReader(db).readNeedsYouSnapshot({ candidateStatuses: ['waiting'] });
  assert.deepEqual(snapshot.rows.map(candidate => Number(candidate.id)), [1, 2]);
});
