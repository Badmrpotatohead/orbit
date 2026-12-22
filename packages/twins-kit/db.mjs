import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

async function adminQuery(url, statement) {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    return await client.query(statement);
  } finally {
    await client.end();
  }
}

export async function createTestDatabase({ schema = 'schema.sql', adminUrl = process.env.E2E_PG_URL } = {}) {
  if (!adminUrl) throw new Error('Set E2E_PG_URL to a local Postgres database with CREATEDB privileges.');
  const url = new URL(adminUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      ['host', 'hostaddr', 'database', 'dbname'].some(key => url.searchParams.has(key))) {
    throw new Error('Use a Postgres URL with its host and database in the URL authority and path.');
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('E2E_PG_URL must point to a loopback Postgres server.');
  }
  const ddl = await readFile(schema, 'utf8');
  const name = 'twins_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  await adminQuery(adminUrl, 'CREATE DATABASE ' + name);
  const pool = new pg.Pool({ connectionString: url.href, max: 4 });
  let poolClosed;
  let dropping;
  function drop() {
    poolClosed ??= pool.end();
    dropping ??= poolClosed.then(() => adminQuery(adminUrl, 'DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)'))
      .catch(error => { dropping = undefined; throw error; });
    return dropping;
  }
  try {
    await pool.query(ddl);
  } catch (error) {
    await drop();
    throw error;
  }
  return { url: url.href, name, query: async (sql, values) => (await pool.query(sql, values)).rows, drop };
}
