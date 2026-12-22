import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { writeConfigFileAtomic } from '../src/config-file-integrity.js';
import { getDatabase } from '../src/db-driver.js';
import {
  loadReferenceDeltaOutcomeLedger,
  migrateReferenceDeltaOutcomeLedgers,
  referenceDeltaOutcomeCounts,
  removeLegacyReferenceDeltaOutcomeLedgers,
  saveReferenceDeltaOutcomes,
} from '../src/reference-delta-outcome-store.js';
import {
  referenceDeltaLedgerOutcome,
  referenceDeltaRowsNeedingScan,
} from '../src/reference-delta.js';

function outcome(overrides = {}) {
  return {
    outcome: 'heuristic_rejected',
    reason: 'not_user_facing',
    rule: 'fixture rule that has no runtime reader',
    matchedText: 'fixture match that has no runtime reader',
    candidateSource: 'fixture',
    policyVersion: 3,
    terminal: true,
    at: '2026-09-10T00:00:00.000Z',
    rowFingerprint: 'completed|fixture',
    history: [{ outcome: 'shipment_pending', policyVersion: 2 }],
    ...overrides,
  };
}

test('#7402 migrates every project ledger to queue.db and keeps config cursor settings', () => {
  const db = getDatabase(':memory:');
  const config = {
    settings: {
      referenceDelta: {
        lastScanned: { orbit: { rowIdentity: 'row:2' }, blc: { rowIdentity: 'row:9' } },
        outcomeLedger: {
          orbit: {
            'row:1': outcome({ rowIdentity: 'row:1', promptNumber: '7400' }),
            7399: outcome({ promptNumber: '7399' }),
          },
          blc: {
            'row:9': outcome({ rowIdentity: 'row:9', promptNumber: '400' }),
          },
        },
      },
      referenceDeltaOutcomeLedger: {
        7398: outcome({ promptNumber: '7398' }),
      },
    },
  };

  const migrated = migrateReferenceDeltaOutcomeLedgers(db, config);
  assert.deepEqual(migrated.projectCounts, { orbit: 3, blc: 1 });
  assert.deepEqual(referenceDeltaOutcomeCounts(db), { blc: 1, orbit: 3 });

  const orbitLedger = loadReferenceDeltaOutcomeLedger(db, 'orbit');
  assert.equal(Object.keys(orbitLedger).length, 3);
  assert.equal(orbitLedger['row:1'].outcome, 'heuristic_rejected');
  assert.equal(referenceDeltaLedgerOutcome(orbitLedger, { id: 1, prompt_number: '7400' }).terminal, true);
  assert.equal(referenceDeltaLedgerOutcome(orbitLedger, { id: 999, prompt_number: '7399' }).terminal, true);
  assert.equal('history' in orbitLedger['row:1'], false);
  assert.equal('reason' in orbitLedger['row:1'], false);

  assert.equal(removeLegacyReferenceDeltaOutcomeLedgers(config), true);
  assert.equal('outcomeLedger' in config.settings.referenceDelta, false);
  assert.equal('referenceDeltaOutcomeLedger' in config.settings, false);
  assert.deepEqual(config.settings.referenceDelta.lastScanned, {
    orbit: { rowIdentity: 'row:2' },
    blc: { rowIdentity: 'row:9' },
  });
  db.close();
});

test('#7402 retry and policy consumers work from the relocated ledger', () => {
  const db = getDatabase(':memory:');
  saveReferenceDeltaOutcomes(db, 'orbit', {
    'row:1': outcome({ rowIdentity: 'row:1', promptNumber: '1', outcome: 'appended' }),
    'row:2': outcome({ rowIdentity: 'row:2', promptNumber: '2', outcome: 'ai_error', terminal: false }),
    'row:3': outcome({ rowIdentity: 'row:3', promptNumber: '3', policyVersion: 2 }),
  });
  const rows = [1, 2, 3].map(id => ({ id, prompt_number: String(id), status: 'completed' }));
  const ledger = loadReferenceDeltaOutcomeLedger(db, 'orbit');
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, ledger, 3).map(row => row.id), [2, 3]);
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, ledger, 2).map(row => row.id), [2]);
  db.close();
});

test('#7402 migration keeps the source config when any legacy outcome is invalid', () => {
  const db = getDatabase(':memory:');
  const config = {
    settings: {
      referenceDelta: {
        outcomeLedger: {
          orbit: {
            'row:1': outcome({ rowIdentity: 'row:1', promptNumber: '1' }),
            broken: 'not-an-outcome',
          },
        },
      },
    },
  };

  assert.throws(
    () => migrateReferenceDeltaOutcomeLedgers(db, config),
    /refused to discard 1 invalid orbit outcome/,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(config.settings.referenceDelta, 'outcomeLedger'), true);
  db.close();
});

test('#7402 latest-only upserts do not grow history and stale migration retries cannot overwrite newer state', () => {
  const db = getDatabase(':memory:');
  saveReferenceDeltaOutcomes(db, 'orbit', {
    'row:7': outcome({ rowIdentity: 'row:7', promptNumber: '7', outcome: 'classifier_rejected', at: '2026-09-11T00:00:00.000Z' }),
  });
  saveReferenceDeltaOutcomes(db, 'orbit', {
    'row:7': outcome({ rowIdentity: 'row:7', promptNumber: '7', outcome: 'appended', at: '2026-09-12T00:00:00.000Z', history: new Array(100).fill({ large: true }) }),
  });
  saveReferenceDeltaOutcomes(db, 'orbit', {
    'row:7': outcome({ rowIdentity: 'row:7', promptNumber: '7', outcome: 'shipment_pending', at: '2026-09-10T00:00:00.000Z' }),
  });
  saveReferenceDeltaOutcomes(db, 'orbit', {
    'row:7': outcome({ rowIdentity: 'row:7', promptNumber: '7', outcome: 'ai_error', at: null }),
  });
  const ledger = loadReferenceDeltaOutcomeLedger(db, 'orbit');
  assert.equal(Object.keys(ledger).length, 1);
  assert.equal(ledger['row:7'].outcome, 'appended');
  assert.equal('history' in ledger['row:7'], false);
  db.close();
});

test('#7402 config publication leaves the live file untouched on partial writes or rename failure', () => {
  const root = mkdtempSync(join(process.cwd(), '.orbit', 'tmp', 'config-safe-7402-'));
  const target = join(root, 'config.json');
  const original = '{"projects":{"orbit":{"path":"C:/Orbit"}}}';
  writeFileSync(target, original, 'utf8');
  try {
    const partialOps = {
      ...fs,
      writeFileSync(descriptor, text, encoding) {
        fs.writeFileSync(descriptor, String(text).slice(0, 8), encoding);
      },
    };
    assert.throws(() => writeConfigFileAtomic(target, '{"projects":{"new":{}}}', { ops: partialOps, retryDelays: [] }));
    assert.equal(readFileSync(target, 'utf8'), original);

    const renameError = Object.assign(new Error('locked'), { code: 'EPERM' });
    const renameOps = { ...fs, renameSync() { throw renameError; } };
    assert.throws(
      () => writeConfigFileAtomic(target, '{"projects":{"new":{}}}', { ops: renameOps, retryDelays: [] }),
      error => error === renameError,
    );
    assert.equal(readFileSync(target, 'utf8'), original);
    assert.deepEqual(readdirSync(root), ['config.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7402 server reads and writes outcomes through queue.db, not config settings', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(source, /loadReferenceDeltaOutcomeLedger\(getDb\(\), projectSlug\)/);
  assert.match(source, /saveReferenceDeltaOutcomes\(getDb\(\), projectSlug, outcomes\)/);
  assert.doesNotMatch(source, /state\.outcomeLedger|settings\?\.referenceDeltaOutcomeLedger|outcomeLedger\[projectSlug\]/);
});
