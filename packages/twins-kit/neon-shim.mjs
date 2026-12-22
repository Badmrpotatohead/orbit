// Stand-in for '@neondatabase/serverless' during e2e runs. The app's API code
// calls neon(url) and uses tagged templates (sql`...`) plus
// sql.transaction([...]). This gives it the same surface backed by a real
// Postgres through 'pg', so queries run for real against the test database.
import pg from 'pg';

const pools = new Map();
function poolFor(url) {
  if (!pools.has(url)) pools.set(url, new pg.Pool({ connectionString: url, max: 8 }));
  return pools.get(url);
}

export async function endAllPools() {
  const all = [...pools.values()];
  pools.clear();
  await Promise.all(all.map((p) => p.end().catch(() => {})));
}
globalThis.__e2eEndNeonPools = endAllPools;

function toQuery(strings, values) {
  if (typeof strings === 'string') return { text: strings, values: values || [] };
  let text = strings[0];
  for (let i = 1; i < strings.length; i += 1) text += '$' + i + strings[i];
  return { text, values };
}

// Neon queries are lazy: sql`...` returns a promise-like that runs when awaited,
// so sql.transaction() can receive un-run queries.
class LazyQuery {
  constructor(pool, query) { this.pool = pool; this.query = query; }
  run(client) {
    return (client || this.pool).query(this.query.text, this.query.values).then((r) => r.rows);
  }
  then(ok, bad) { return this.run().then(ok, bad); }
  catch(bad) { return this.run().catch(bad); }
  finally(fn) { return this.run().finally(fn); }
}

export function neon(url) {
  if (!url) throw new Error('neon(): no database URL');
  const pool = poolFor(url);
  const sql = (strings, ...values) => new LazyQuery(pool, toQuery(strings, values));
  sql.query = (text, params) => new LazyQuery(pool, toQuery(text, params));
  sql.transaction = async (queries) => {
    const list = typeof queries === 'function' ? queries(sql) : queries;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = [];
      for (const q of list) out.push(await q.run(client));
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };
  return sql;
}

export class NeonDbError extends Error {}
export const neonConfig = {};
export default { neon, neonConfig, NeonDbError };
