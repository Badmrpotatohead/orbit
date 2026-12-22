import '../register.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createTestDatabase } from '../db.mjs';
import { refreshFromDb } from '../schema/refresh-from-db.mjs';

test('create a fresh DB, extract just its structure, and drop it', {
  skip: process.env.E2E_PG_URL ? false : 'Set E2E_PG_URL to run the real Postgres create/drop round trip.',
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twins-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const schema = path.join(dir, 'schema.sql');
  await writeFile(schema, `CREATE TABLE messages(id serial PRIMARY KEY, subject text UNIQUE CHECK (subject <> ''));
    CREATE UNIQUE INDEX folded ON messages(lower(subject));
    CREATE TABLE messages_backup_old(id int);
    INSERT INTO messages(subject) VALUES ('fixture row');`);
  const db = await createTestDatabase({ schema });
  t.after(db.drop);
  assert.deepEqual(await db.query('SELECT subject FROM messages'), [{ subject: 'fixture row' }]);
  await refreshFromDb({ dir, url: db.url });
  const ddl = await readFile(schema, 'utf8');
  assert.doesNotMatch(ddl, /fixture row|messages_backup_old/);
  for (const pattern of [/PRIMARY KEY/, / UNIQUE /, /CREATE UNIQUE INDEX/, /CHECK/]) assert.match(ddl, pattern);
  const copy = await createTestDatabase({ schema });
  t.after(copy.drop);
  assert.deepEqual(await copy.query('SELECT subject FROM messages'), []);
  await db.drop();
  const admin = new pg.Client({ connectionString: process.env.E2E_PG_URL });
  try {
    await admin.connect();
    assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [db.name])).rowCount, 0);
  } finally { await admin.end(); }
});
