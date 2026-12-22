import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(scratch, 'point-read-7135-'));
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
  projects: Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`fixture-${i}`, {
    path: process.env.ORBIT_CONFIG_DIR, notes: 'fixture'.repeat(4000),
  }])), settings: {},
}));
const queue = await import('../src/queue.js');
const config = await import('../src/config.js');
await queue.initQueue();
const db = queue.getDb();
config.loadConfig();

test('runtime point reads preserve live/archive data without schema work or config cloning', () => {
  const insert = db.prepare("INSERT INTO prompts(project, content, status, prompt_number, metadata, log_path) VALUES ('fixture-0', 'fixture', 'running', ?, ?, ?)");
  const live = Number(insert.run('1', '{"fixture":true}', 'fixture.log').lastInsertRowid);
  const archived = Number(insert.run('2', '{"archived":true}', 'archived.log').lastInsertRowid);
  db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(archived);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(archived);
  const hits = config.getConfigCacheDiagnostics().cacheHits;
  const prepare = db.prepare;
  let schemaReads = 0;
  let statements = 0;
  db.prepare = function(sql, ...args) {
    statements++;
    if (/PRAGMA|sqlite_schema|CREATE|ALTER/i.test(sql)) schemaReads++;
    return prepare.call(this, sql, ...args);
  };
  try {
    for (let i = 0; i < 1000; i++) {
      const row = queue.getById(live, { decorateDispatch: false });
      assert.equal(row.id, live);
      assert.deepEqual(row.metadata, { fixture: true });
      assert.equal(row.log_path, 'fixture.log');
    }
    assert.equal(statements, 1000, 'one indexed point read per live observation');
    assert.equal(schemaReads, 0);
    assert.equal(config.getConfigCacheDiagnostics().cacheHits, hits);
    assert.deepEqual(queue.getById(archived, { decorateDispatch: false }).metadata, { archived: true });
    assert.equal(queue.getById(-1, { decorateDispatch: false }), null);
    const decorated = queue.getById(live);
    assert.ok('dispatchEligibility' in decorated, 'default callers retain approval projection');
  } finally { db.prepare = prepare; }
});
