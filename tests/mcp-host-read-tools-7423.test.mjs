import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { getDatabase } from '../src/db-driver.js';
import {
  executeHostSensitiveReadTool,
  validateReadonlyQueueQuery,
} from '../src/mcp-host-read-tools.js';

const operator = { authority: 'operator', credentialKind: 'operator-token', accountId: null, requestedProject: null, reason: 'test' };
const projectAgent = { authority: 'project-agent', credentialKind: 'project-token', accountId: null, requestedProject: 'orbit', reason: 'test' };

test('operator can read a bounded server log over a tunnel while project-agent is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-host-read-'));
  const serverLogPath = join(dir, 'server.log');
  try {
    writeFileSync(serverLogPath, ['first', 'authority accepted', 'last'].join('\n'));
    const allowed = await executeHostSensitiveReadTool('orbit_read_server_log', { grep: 'authority', tail_lines: 20 }, {
      authorization: operator, serverLogPath,
    });
    assert.equal(allowed.isError, undefined);
    assert.match(allowed.content[0].text, /authority accepted/);

    const refused = await executeHostSensitiveReadTool('orbit_read_server_log', {}, {
      authorization: projectAgent, serverLogPath,
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /project-agent/);
    assert.match(refused.content[0].text, /operator/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue DB tool permits parameterized SELECT with a row cap and rejects writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-queue-read-'));
  const queueDbPath = join(dir, 'queue.db');
  const db = getDatabase(queueDbPath);
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT); INSERT INTO prompts(project) VALUES (\'orbit\'), (\'other\'), (\'orbit\');');
  } finally {
    db.close();
  }
  try {
    const allowed = await executeHostSensitiveReadTool('orbit_query_queue_db_readonly', {
      sql: 'SELECT id, project FROM prompts WHERE project = ? ORDER BY id',
      params: ['orbit'], row_limit: 1,
    }, { authorization: operator, queueDbPath });
    const payload = JSON.parse(allowed.content[0].text);
    assert.equal(payload.rows.length, 1);
    assert.equal(payload.truncated, true);

    for (const sql of ['DELETE FROM prompts', 'PRAGMA table_info(prompts)', 'SELECT 1; DELETE FROM prompts']) {
      assert.equal(validateReadonlyQueueQuery(sql).ok, false, sql);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
