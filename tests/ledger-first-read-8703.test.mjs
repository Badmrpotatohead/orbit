import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import express from 'express';
import { getDatabase } from '../src/db-driver.js';
import { createLedgerService } from '../src/ledger/service.js';
import { mountLedgerRoutes } from '../src/routes/ledger.js';

test('concurrent Fleet statement and source-page reads initialize a fresh Ledger', async (t) => {
  mkdirSync('.orbit/tmp', { recursive: true });
  const profile = mkdtempSync(resolve('.orbit/tmp/ledger-first-read-8703-'));
  const ledgerPath = join(profile, 'ledger.db');
  // Reproduce the window after a worker has created SQLite's file and before
  // its first migration commits. A reader must not see a missing-table error.
  getDatabase(ledgerPath, { queueHistory: false }).close();
  const service = createLedgerService({ ledgerPath, queuePath: join(profile, 'queue.db') });
  const app = express();
  mountLedgerRoutes(app, { service, projects: () => [], requireAuthority: (_req, _res, next) => next() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const base = `http://127.0.0.1:${server.address().port}/api/ledger`;
  const [summary, lines] = await Promise.all([
    fetch(`${base}/summary?month=2026-01`), fetch(`${base}/lines?month=2026-01`),
  ]);
  const [statement, detail] = await Promise.all([summary.json(), lines.json()]);
  assert.deepEqual([summary.status, lines.status], [200, 200], JSON.stringify({ statement, detail }));
  assert.equal(statement.empty, true);
  assert.deepEqual(statement.groups, []);
  assert.deepEqual(detail.lines, []);
});
