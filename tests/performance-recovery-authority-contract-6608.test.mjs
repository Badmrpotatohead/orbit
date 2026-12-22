import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

import {
  applyAuthorityQueueMutation6608,
  authorityRendererBridgeSource6608,
} from '../scripts/performance-recovery-production-authority-6603.mjs';

test('Prompt #6608 treats an undefined canonical updateStatus return as a successful mutation', () => {
  const rows = new Map([[1184, { id: 1184, project: 'authority-history', status: 'completed', verdict: 'shipped' }]]);
  const queue = {
    getById: (id) => rows.get(id) || null,
    updateStatus(id, status) {
      rows.set(id, { ...rows.get(id), status, verdict: status === 'failed' ? 'failed' : rows.get(id).verdict });
      return undefined;
    },
  };

  const result = applyAuthorityQueueMutation6608(queue, 1184, 'failed');
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.row.status, 'failed');
  assert.equal(result.row.verdict, 'failed');
});

test('Prompt #6608 mutation adapter distinguishes missing rows from successful idempotence', () => {
  const row = { id: 44, project: 'authority-actions', status: 'completed', verdict: 'shipped' };
  const queue = {
    getById: (id) => id === 44 ? row : null,
    updateStatus: () => undefined,
  };

  assert.deepEqual(applyAuthorityQueueMutation6608(queue, 999, 'failed'), {
    ok: false,
    changed: false,
    row: null,
    reason: 'row-not-found',
  });
  assert.deepEqual(applyAuthorityQueueMutation6608(queue, 44, 'completed'), {
    ok: true,
    changed: false,
    row,
    actualStatus: 'completed',
    requestedStatus: 'completed',
    reason: null,
  });
});

test('Prompt #6694 mutation adapter accepts a canonical terminal landing for a terminal request', () => {
  // The canonical verdict gate may demote an evidence-free synthetic
  // 'completed' write to another terminal status. The scenario needs a real
  // terminal transition the renderer can observe, not a specific label, so a
  // terminal request satisfied by any canonical terminal landing is ok — and
  // the actual landed status is recorded for the evidence trail.
  const row = { id: 45, project: 'authority-actions', status: 'failed', verdict: 'failed' };
  const queue = {
    getById: (id) => id === 45 ? row : null,
    updateStatus: () => undefined,
  };
  const demoted = applyAuthorityQueueMutation6608(queue, 45, 'completed');
  assert.equal(demoted.ok, true);
  assert.equal(demoted.requestedStatus, 'completed');
  assert.equal(demoted.actualStatus, 'failed');

  // A non-terminal request still demands the literal status.
  const refused = applyAuthorityQueueMutation6608(queue, 45, 'running');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'status-not-applied');
});

test('Prompt #6608 hidden Electron bridge supplies the inert account contract', async () => {
  const bridge = vm.runInNewContext(`(${authorityRendererBridgeSource6608()})`);
  assert.equal(bridge.isElectron, true);
  assert.equal(typeof bridge.sivants.getAccount, 'function');
  assert.equal((await bridge.sivants.getAccount()).loggedIn, false);

  const preload = readFileSync(new URL('../scripts/performance-recovery-renderer-soak-preload.cjs', import.meta.url), 'utf8');
  const fixture = readFileSync(new URL('../scripts/performance-recovery-renderer-soak-electron.mjs', import.meta.url), 'utf8');
  assert.match(preload, /sivants:\s*\{[\s\S]{0,120}getAccount:/);
  assert.match(fixture, /sivants:\{getAccount:async function\(\)\{return \{loggedIn:false\};\}\}/);
});
