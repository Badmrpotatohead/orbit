// #7634 — the integration-content audit's own bookkeeping write (persistResult
// in src/integration-content-audit.js, which only ever SETs the
// integration_content_* columns) must not read as "a change to the prompt":
// it must not bump prompts.updated_at, because that field is what re-surfaced
// long-finished rows in views that sort history by recency. Before this fix,
// prompts_updated_at was `AFTER UPDATE ON prompts` with no column filter, so
// every persistResult() write bumped it unconditionally — this suite is the
// failing-first regression for that trigger.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testDir = join(import.meta.dirname, '..', '.orbit', 'tmp', `queue-updated-at-audit-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

// Dynamic imports, deliberately AFTER ORBIT_CONFIG_DIR is set: a static
// top-level `import` is hoisted ahead of this file's own statements, so a
// static import of any module that transitively reaches src/paths.js would
// freeze paths.js's env-derived constants (queueDb included) against the
// wrong (default/production) config dir before this line ever runs.
const queue = await import('../src/queue.js');
const { AUDIT_COLUMNS } = await import('../src/integration-content-audit.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const SENTINEL_UPDATED_AT = '2000-01-01T00:00:00.000';

// integration_content_state carries a CHECK constraint (NULL or
// merged/unmerged/undetermined); every other AUDIT_COLUMNS entry is a plain
// TEXT column that accepts any fixture string.
function fixtureValueFor(column) {
  if (column.endsWith('attempts')) return 1;
  return column === 'integration_content_state' ? 'merged' : `fixture-${column}`;
}

test('retry columns are nullable in hot, archive and retained-history schemas', () => {
  for (const table of ['main.prompts', 'main.prompts_archive', 'queue_history.prompts_archive']) {
    const [schema, name] = table.split('.');
    const columns = db.prepare(`PRAGMA ${schema}.table_info(${name})`).all();
    for (const column of AUDIT_COLUMNS.slice(-4)) {
      const stored = columns.find(c => c.name === column);
      assert.ok(stored, `${table}.${column} exists`);
      assert.equal(stored.notnull, 0);
    }
  }
});

let nextPromptNumber = 1;
function insertRow() {
  const promptNumber = `7634-${nextPromptNumber++}`;
  const info = db.prepare(`
    INSERT INTO prompts (project, content, prompt_number, status)
    VALUES ('audit-bookkeeping-fixture', '[Orbit] Prompt #7634 — fixture', ?, 'completed')
  `).run(promptNumber);
  const id = info.lastInsertRowid;
  // Pin updated_at to a fixed sentinel so later comparisons don't depend on
  // clock resolution — 'updated_at' is itself excluded from the trigger's
  // OF-list, so this does not re-bump it.
  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = ?').run(SENTINEL_UPDATED_AT, id);
  return id;
}

test('an audit-only write (the exact column set persistResult uses) does not bump updated_at', () => {
  const id = insertRow();
  assert.equal(db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at, SENTINEL_UPDATED_AT);

  const setClause = AUDIT_COLUMNS.map(name => `${name} = ?`).join(', ');
  const values = AUDIT_COLUMNS.map(fixtureValueFor);
  db.prepare(`UPDATE prompts SET ${setClause} WHERE id = ?`).run(...values, id);

  const row = db.prepare('SELECT updated_at, integration_content_evidence FROM prompts WHERE id = ?').get(id);
  assert.equal(row.updated_at, SENTINEL_UPDATED_AT, 'audit-only write must not bump updated_at');
  assert.equal(row.integration_content_evidence, 'fixture-integration_content_evidence');
});

test('a real business-column write still bumps updated_at (the trigger is not simply disabled)', () => {
  const id = insertRow();
  db.prepare(`UPDATE prompts SET status = 'partial' WHERE id = ?`).run(id);
  const row = db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id);
  assert.notEqual(row.updated_at, SENTINEL_UPDATED_AT, 'a genuine field change must still bump updated_at');
});

test('a mixed write (one audit column plus one business column) still bumps updated_at', () => {
  const id = insertRow();
  db.prepare(`UPDATE prompts SET integration_content_state = 'merged', verdict_evidence = 'x' WHERE id = ?`).run(id);
  const row = db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id);
  assert.notEqual(row.updated_at, SENTINEL_UPDATED_AT, 'a mixed write must still bump updated_at');
});

test('history ordering by updated_at is unaffected by an audit-only pass', () => {
  const older = insertRow();
  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000', older);
  const newer = insertRow();
  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000', newer);

  const before = db.prepare(`
    SELECT id FROM prompts WHERE id IN (?, ?) ORDER BY updated_at DESC
  `).all(older, newer).map(r => r.id);
  assert.deepEqual(before, [newer, older]);

  const setClause = AUDIT_COLUMNS.map(name => `${name} = ?`).join(', ');
  const values = AUDIT_COLUMNS.map(fixtureValueFor);
  db.prepare(`UPDATE prompts SET ${setClause} WHERE id = ?`).run(...values, older);

  const after = db.prepare(`
    SELECT id FROM prompts WHERE id IN (?, ?) ORDER BY updated_at DESC
  `).all(older, newer).map(r => r.id);
  assert.deepEqual(after, [newer, older], 'the older row must not resurface after an audit-only write');
});
