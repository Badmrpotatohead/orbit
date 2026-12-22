import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  completionLogFamilyHasPromptOffThread,
  reconcileCompletionLogAccountingOffThread,
} from '../src/completion-projection-worker-client.js';

test('#8116 completion-log candidate selection and family reads stay in the existing projection worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-completion-log-worker-'));
  const dbPath = join(root, 'queue.db');
  const logPath = join(root, 'COMPLETION_LOG.md');
  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, created_at TEXT, content TEXT, metadata TEXT);
      CREATE TABLE integrity_flags (queue_row_id INTEGER, class TEXT, resolved_at TEXT);
    `);
    const insert = db.prepare('INSERT INTO prompts (id, project, prompt_number, status, created_at, content, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run(1, 'worker-fixture', '8116', 'completed', '2026-10-01T00:00:00.000Z', 'must not cross worker boundary', '{"large":true}');
    insert.run(2, 'worker-fixture', '8117', 'partial', '2026-10-01T00:00:00.000Z', 'also worker-only', '{"large":true}');
    insert.run(3, 'worker-fixture', '5000', 'completed', '2026-05-01T00:00:00.000Z', 'pre-cutoff', '{}');
    db.close();

    writeFileSync(logPath, '| #8116 | ✅ | active entry | abc8116 | 2026-10-01 |\n');
    writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), '## PROMPT #8118 — archived entry\n');

    const result = await reconcileCompletionLogAccountingOffThread({
      dbPath,
      project: 'worker-fixture',
      logPath,
      cutoff: '2026-06-01',
    });

    assert.equal(result.checked, 2);
    assert.deepEqual(result.missingEntries, [{ queueRowId: 2, promptNumber: '8117' }]);
    assert.equal('content' in result.missingEntries[0], false);
    assert.equal(await completionLogFamilyHasPromptOffThread(logPath, '8118'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
