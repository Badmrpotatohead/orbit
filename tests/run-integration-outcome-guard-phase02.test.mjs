import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  assertStoredOutcomeBranchCeiling,
  inventoryStoredOutcomeBranchesFromSources,
} from './helpers/run-integration-query-inventory.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Program C Phase 02: stored outcome branches stay at the frozen ceiling', () => {
  const inventory = assertStoredOutcomeBranchCeiling(projectRoot);
  assert.ok(inventory.every(entry => entry.file !== 'src/run-truth.js'));
});

test('Program C Phase 02: guard catches legacy and demoted stored-outcome branches', () => {
  const inventory = inventoryStoredOutcomeBranchesFromSources({
    'src/legacy-branch.js': `
      import { readStoredRunIntegrationRows } from './run-truth.js';
      export function decide(db) {
        const tx = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId: 1 })[0];
        return tx.state === 'complete';
      }
    `,
    'src/demoted-branch.js': `
      import { readStoredRunIntegrationRows } from './run-truth.js';
      export function decide(db) {
        const tx = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId: 1 })[0];
        if (tx.logged_state === 'logged_failed') return false;
        return true;
      }
    `,
    'src/log-only.js': `
      import { readStoredRunIntegrationRows } from './run-truth.js';
      export function describe(db) {
        const tx = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId: 1 })[0];
        return { observed: tx.logged_state };
      }
    `,
  });
  assert.deepEqual(inventory.map(entry => entry.file), [
    'src/legacy-branch.js',
    'src/demoted-branch.js',
  ]);
});
