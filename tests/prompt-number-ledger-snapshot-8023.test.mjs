import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from './helpers/sqlite.mjs';
import { copyLedgerForReadOnlyGate } from '../scripts/prompt-number-pre-push-gate.mjs';

test('#8023 snapshots committed WAL rows from the live ledger', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-ledger-snapshot-8023-'));
  const liveDbPath = join(directory, 'queue.db');
  const writer = new Database(liveDbPath);
  const secondWriter = new Database(liveDbPath);
  let snapshot;
  try {
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec('CREATE TABLE ledger_rows (value TEXT NOT NULL)');
    writer.prepare('INSERT INTO ledger_rows (value) VALUES (?)').run('first connection');
    secondWriter.prepare('INSERT INTO ledger_rows (value) VALUES (?)').run('second connection, uncheckpointed');

    assert.equal(existsSync(`${liveDbPath}-wal`), true, 'the fixture must have committed WAL frames');
    const ledgerCopy = await copyLedgerForReadOnlyGate(liveDbPath, Database);
    snapshot = new Database(ledgerCopy.copy, { readOnly: true });

    assert.deepEqual(
      snapshot.prepare('SELECT value FROM ledger_rows ORDER BY rowid').all(),
      [
        { value: 'first connection' },
        { value: 'second connection, uncheckpointed' },
      ],
    );
    snapshot.close();
    snapshot = null;
    rmSync(ledgerCopy.directory, { recursive: true, force: true });
  } finally {
    try { snapshot?.close(); } catch {}
    try { secondWriter.close(); } catch {}
    try { writer.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  }
});
