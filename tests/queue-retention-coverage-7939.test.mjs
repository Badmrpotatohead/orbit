import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'orbit-retention-coverage-'));
const { initQueue, getDb } = await import('../src/queue.js');
const { assertRetentionCoverage, QUEUE_RETENTION_POLICIES } = await import('../src/queue-retention-policy.js');

test('every initialized queue table declares a justified retention policy', async () => {
  await initQueue();
  assertRetentionCoverage(getDb());
});

// Ledger opens ledger.db with queueHistory:false, not queue.db. Keep this an
// exact module exception so a new lazy queue module cannot silently opt out.
const independentSchemas = new Set(['ledger/schema.js']);
function assertSourceCoverage(root) {
  const declarations = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.(?:js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
        && !independentSchemas.has(relative(root, path).replaceAll('\\', '/'))) {
        const source = readFileSync(path, 'utf8');
        for (const match of source.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?([a-z][a-z0-9_]*)["`\]]?\s*\(/gi)) {
          // This migration renames its staging table in the same transaction;
          // demand the target's policy rather than treating it as live schema.
          const rename = [...source.matchAll(/ALTER\s+TABLE\s+(\w+)\s+RENAME\s+TO\s+(\w+)/gi)]
            .find(rename => !QUEUE_RETENTION_POLICIES[match[1]] && rename[1] === match[1]);
          declarations.push({ table: rename?.[2] || match[1], path });
        }
      }
    }
  }
  visit(root);
  const missing = declarations.filter(({ table }) => !QUEUE_RETENTION_POLICIES[table]?.justification);
  assert.deepEqual(missing, [], `missing policy/ownership: ${missing.map(d => `${d.table} (${d.path})`).join(', ')}`);
  return declarations;
}

test('schema declarations outside initQueue cannot bypass coverage', () => {
  const declarations = assertSourceCoverage(fileURLToPath(new URL('../src/', import.meta.url)));
  for (const table of ['prompt_submissions', 'security_full_audits']) {
    assert.ok(declarations.some(d => d.table === table), `${table} lazy declaration was collected`);
  }
});

test('a new lazy module without a policy fails source coverage before it is initialized', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-lazy-schema-'));
  try {
    writeFileSync(join(root, 'lazy.js'), 'export function ensure(db) { db.exec(`CREATE\nTABLE IF NOT EXISTS lazy_unmapped (id INTEGER PRIMARY KEY)`); }');
    assert.throws(() => assertSourceCoverage(root), /lazy_unmapped/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('findings tool usage evidence is retained', () => {
  assert.equal(QUEUE_RETENTION_POLICIES.project_findings_tool_calls.kind, 'keep-forever');
});

test('a later table fails closed rather than receiving a default policy', async () => {
  await initQueue();
  const db = getDb();
  db.exec('CREATE TABLE future_unclassified_table (id INTEGER PRIMARY KEY)');
  try { assert.throws(() => assertRetentionCoverage(db), /future_unclassified_table/); }
  finally { db.exec('DROP TABLE future_unclassified_table'); }
});
