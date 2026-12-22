import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySqlRisk, isReadOnlySqlQuery, normalizeSqlForReadOnlyCheck } from '../src/classify-sql-risk.js';

const additive = (sql) => assert.equal(classifySqlRisk(sql), 'additive', `expected ADDITIVE: ${sql}`);
const destructive = (sql) => assert.equal(classifySqlRisk(sql), 'destructive', `expected DESTRUCTIVE: ${sql}`);

test('additive — schema/index/insert', () => {
  additive("ALTER TABLE orgs ALTER COLUMN webhookSecret SET DEFAULT gen_random_uuid()");
  additive("ALTER TABLE orgs ADD COLUMN x text");
  additive("CREATE INDEX idx_orgs_name ON orgs (name)");
  additive("CREATE TABLE foo (id int)");
  additive("CREATE UNIQUE INDEX CONCURRENTLY idx ON orgs (slug)");
  additive("INSERT INTO orgs (id, name) VALUES (1, 'a')");
  additive("INSERT INTO orgs (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  additive("ALTER TABLE orgs ALTER COLUMN x DROP DEFAULT");
  additive("COMMENT ON TABLE orgs IS 'hello'");
});

test('additive — read-only queries auto-run (never prompt)', () => {
  additive("SELECT * FROM orgs");
  additive("SELECT * FROM orgs WHERE id = 1");
  additive("EXPLAIN SELECT * FROM orgs");
  additive("WITH x AS (SELECT 1) SELECT * FROM x");
  additive("SHOW search_path");
});

test('destructive — irreversible / overwriting writes', () => {
  destructive("DELETE FROM orgs WHERE id = 1");
  destructive("DROP TABLE orgs");
  destructive("TRUNCATE orgs");
  destructive("UPDATE orgs SET x = 1 WHERE id = 2");
  destructive("ALTER TABLE orgs DROP COLUMN x");
  destructive("ALTER TABLE orgs ALTER COLUMN x TYPE int");
  destructive("GRANT ALL ON orgs TO bob");
  destructive("REVOKE ALL ON orgs FROM bob");
  destructive("ALTER TABLE orgs ALTER COLUMN x SET NOT NULL");
  destructive("ALTER TABLE orgs RENAME TO companies");
  destructive("CREATE OR REPLACE VIEW v AS SELECT 1");
  destructive("CREATE FUNCTION f() RETURNS int AS 'select 1' LANGUAGE sql");
});

test('BYPASS — must be destructive', () => {
  // CTE-wrapped DELETE then INSERT — token anywhere catches the DELETE.
  destructive("WITH d AS (DELETE FROM users RETURNING *) INSERT INTO log SELECT * FROM d");
  // ON CONFLICT DO UPDATE is a conditional overwrite.
  destructive("INSERT INTO subs (id, status) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET status = excluded.status");
  // DROP appended past char 200 — multi-statement split catches it.
  destructive("INSERT INTO log (note) VALUES ('" + "x".repeat(220) + "'); DROP TABLE orgs");
  // DROP buried in a dollar-quoted body — leading DO is not allowlisted, body stripped.
  destructive("DO $$ BEGIN DROP TABLE orgs; END $$");
  destructive("DO $body$ DELETE FROM orgs $body$");
});

test('BYPASS — must stay additive (no phantom split)', () => {
  // Semicolon + DROP live inside a string literal → single additive INSERT.
  additive("INSERT INTO t (note) VALUES ('a; DROP TABLE x')");
  additive("INSERT INTO t (note) VALUES ('it''s a DELETE; really')");
});

test('garbage / unparseable → destructive', () => {
  destructive("asdf jkl qwerty");
  destructive("");
  destructive("   ");
  destructive(";;;");
});

test('multi-statement → highest risk wins', () => {
  destructive("INSERT INTO a (x) VALUES (1); DELETE FROM b");
  additive("INSERT INTO a (x) VALUES (1); CREATE INDEX i ON a (x)");
});

test('normalizer strips noise', () => {
  assert.equal(normalizeSqlForReadOnlyCheck("/* c */ SELECT 1").normalized, "SELECT 1");
  assert.ok(!normalizeSqlForReadOnlyCheck("SELECT 'a; DROP'").normalized.includes('DROP'));
});

test('isReadOnlySqlQuery still works', () => {
  assert.equal(isReadOnlySqlQuery("SELECT * FROM orgs"), true);
  assert.equal(isReadOnlySqlQuery("DELETE FROM orgs"), false);
  // semicolon hidden inside a string no longer trips the multi-statement guard
  assert.equal(isReadOnlySqlQuery("SELECT 'a;b'"), true);
});
