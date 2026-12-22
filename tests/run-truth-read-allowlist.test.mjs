import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  inventoryRunIntegrationReads,
  inventoryRunIntegrationReadsFromSources,
} from './helpers/run-integration-query-inventory.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = resolve(projectRoot, 'tests/fixtures/run-integration-read-allowlist.json');
const ACCESSOR_FILE = 'src/run-truth.js';
const PHASE_00_MAX_DIRECT_READS = 18;

async function frozenAllowlist() {
  return JSON.parse(await readFile(fixturePath, 'utf8'));
}

test('run-integration direct-read allowlist is exact and may only shrink', async () => {
  const allowlist = await frozenAllowlist();
  const inventory = inventoryRunIntegrationReads(projectRoot);
  const counts = Object.fromEntries([...new Set(inventory.map(entry => entry.file))]
    .sort()
    .map(file => [file, inventory.filter(entry => entry.file === file).length]));

  assert.ok(
    Object.values(allowlist).reduce((total, count) => total + count, 0) <= PHASE_00_MAX_DIRECT_READS,
    'the frozen direct-read ceiling may only shrink; never raise the phase-00 baseline',
  );
  assert.deepEqual(
    counts,
    allowlist,
    'the direct-read inventory changed; remove a stale allowance when a read retires, and never add a bypass',
  );
  assert.deepEqual(
    inventory.filter(entry => entry.file !== ACCESSOR_FILE),
    [],
    'a new run_integration_transactions read bypasses src/run-truth.js',
  );
});

test('run-integration direct-read guard rejects a new file even below the total ceiling', async () => {
  const allowlist = await frozenAllowlist();
  const rogueFile = 'src/new-reader.js';
  const [rogue] = inventoryRunIntegrationReadsFromSources({
    [rogueFile]: `export function bypass(db) {
      return db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = ?').get(1);
    }`,
  });
  assert.equal(rogue.file, rogueFile);
  assert.equal(allowlist[rogueFile], undefined);
  assert.notEqual(rogueFile, ACCESSOR_FILE);
});
