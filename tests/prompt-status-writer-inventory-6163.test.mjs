// Prompt #6163 — prompt-row status single-writer inventory.
//
// This is a checked-in inventory, not a generator. A direct SQLite write to
// prompts.status from a new module must fail until the inventory is explicitly
// reviewed and updated in the same commit.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractPromptStatusWriterInventory,
  extractPromptStatusWritesFromSource,
} from './helpers/prompt-status-writer-inventory.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const INVENTORY_PATH = join(root, 'tests', 'fixtures', 'prompt-status-writer-inventory.json');
const INVENTORY_RELATIVE_PATH = relative(root, INVENTORY_PATH).split('\\').join('/');

function key(entry) {
  return `${entry.file}::${entry.symbols.join(',')}`;
}

test('prompt status writers match the checked-in inventory', () => {
  assert.ok(existsSync(INVENTORY_PATH), `Prompt status writer inventory is missing: ${INVENTORY_RELATIVE_PATH}`);
  const current = extractPromptStatusWriterInventory(root);
  const inventoried = JSON.parse(readFileSync(INVENTORY_PATH, 'utf8'));
  const inventoriedKeys = new Set(inventoried.map(key));
  const currentKeys = new Set(current.map(key));
  const additions = current.filter(entry => !inventoriedKeys.has(key(entry)));
  const stale = inventoried.filter(entry => !currentKeys.has(key(entry)));

  assert.deepEqual(
    additions,
    [],
    `Uninventoried prompt row status writer(s): ${additions.map(entry => entry.file).join(', ')}. `
      + `Review the writer and update ${INVENTORY_RELATIVE_PATH} in the same commit.`,
  );
  assert.deepEqual(
    stale,
    [],
    `Stale prompt row status writer inventory entry or changed writer symbol: ${stale.map(entry => entry.file).join(', ')}. `
      + `Remove or update it in ${INVENTORY_RELATIVE_PATH}; non-writers must not remain sanctioned.`,
  );
});

test('proof: a status write in an uninventoried module is detected by file and symbol', () => {
  const source = `
    export function sneakyStatusWriter(db, id) {
      db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(id);
    }
  `;
  assert.deepEqual(extractPromptStatusWritesFromSource(source, 'src/uninventoried-writer.js'), [{
    file: 'src/uninventoried-writer.js',
    symbol: 'sneakyStatusWriter',
    line: 3,
  }]);
});

test('dynamic SQL values and assignment lists do not hide a status write', () => {
  const source = `
    export function parameterizedStatusWriter(db, id, nextStatus) {
      db.prepare(\`UPDATE prompts SET STATUS = \${nextStatus} WHERE id = ?\`).run(id);
    }
    export function assignmentListStatusWriter(db, id) {
      const assignments = ["status = 'pending'", 'error = NULL'];
      db.prepare(\`UPDATE prompts SET \${assignments.join(', ')} WHERE id = ?\`).run(id);
    }
  `;
  assert.deepEqual(
    extractPromptStatusWritesFromSource(source, 'src/dynamic-writers.js').map(write => write.symbol),
    ['parameterizedStatusWriter', 'assignmentListStatusWriter'],
  );
});

test('read predicates and writes to another table are not prompt status writers', () => {
  const source = `
    export function readonly(db) {
      db.prepare("SELECT status FROM prompts WHERE status = 'running'").all();
      db.prepare("UPDATE sandbox_sessions SET status = 'completed' WHERE id = ?").run(1);
      db.prepare("UPDATE prompts SET metadata = ? WHERE status = 'running'").run('{}');
    }
  `;
  assert.deepEqual(extractPromptStatusWritesFromSource(source, 'src/read-only.js'), []);
});
