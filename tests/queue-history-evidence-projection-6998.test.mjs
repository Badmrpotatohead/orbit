// #6998 — getAllHistory's narrow evidence projection.
//
// The shipping-health aggregate read 200 `SELECT *` history rows per project
// across every configured project and JSON.parsed every row's metadata, while
// reading only status/verdict/commit fields. Those rows were 197.8MB of
// still-live heap in a live allocation profile. This test fences the narrowed
// read: the heavy columns must be absent, metadata must not be parsed into an
// object graph, and the fields the divergence reader actually consumes must
// still be present.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('#6998 history evidence projection drops content and metadata but keeps verdict evidence', {
  skip: !process.versions.electron,
}, async () => {
  const scratchRoot = join(resolve('.'), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const configDir = mkdtempSync(join(scratchRoot, 'queue-history-projection-6998-'));
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot }, null, 2));
  const priorConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = configDir;
  try {
    const queue = await import('../src/queue.js');
    await queue.initQueue();
    const heavyContent = 'x'.repeat(20_000);
    const id = queue.enqueue('leakproj', `[LeakProj] Prompt #1 — ${heavyContent}`);
    queue.getDb().prepare('UPDATE prompts SET status = ?, verdict = ?, metadata = ? WHERE id = ?')
      .run('completed', 'shipped', JSON.stringify({ big: 'y'.repeat(20_000) }), id);

    const full = queue.getAllHistory('leakproj', { limit: 10 });
    assert.equal(full.length, 1);
    assert.equal(typeof full[0].content, 'string', 'the default read is unchanged for row renderers');
    assert.equal(typeof full[0].metadata, 'object', 'the default read still parses metadata');

    const lean = queue.getAllHistory('leakproj', {
      limit: 10,
      columns: queue.PROMPT_HISTORY_EVIDENCE_COLUMNS,
    });
    assert.equal(lean.length, 1);
    const row = lean[0];
    assert.equal('content' in row, false, 'prompt content must never enter the aggregate path');
    assert.equal('metadata' in row, false, 'metadata must never be parsed into a row object graph');
    assert.equal(row.id, id);
    assert.equal(row.project, 'leakproj');
    assert.equal(row.status, 'completed');
    assert.equal(row.verdict, 'shipped');
    for (const column of ['report_status', 'commit_verified_hash', 'reported_commit_hash', 'prompt_number']) {
      assert.equal(column in row, true, `divergence evidence column missing: ${column}`);
    }

    const leanBytes = Buffer.byteLength(JSON.stringify(lean), 'utf8');
    const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
    assert.equal(leanBytes * 20 < fullBytes, true,
      `expected a large reduction, got lean=${leanBytes} full=${fullBytes}`);

    // An unknown column is dropped rather than thrown; the columns the query
    // itself filters and orders on always survive.
    const defensive = queue.getAllHistory('leakproj', { limit: 10, columns: ['status', 'no_such_column'] });
    assert.deepEqual(Object.keys(defensive[0]).sort(), ['created_at', 'id', 'project', 'status']);
  } finally {
    if (priorConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = priorConfigDir;
    // Windows keeps the SQLite handle open for the life of the process, so
    // scratch removal is best-effort; the temp root is swept independently.
    try { rmSync(configDir, { recursive: true, force: true }); } catch { /* EBUSY on Windows */ }
  }
});
