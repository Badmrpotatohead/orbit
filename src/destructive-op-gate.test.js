import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyDbWriteSql } from './destructive-op-gate.js';

// Deny-list model (#3925): auto-approve everything EXCEPT destructive ops.

test('classifyDbWriteSql auto-approves reads and inspection queries', () => {
  assert.equal(classifyDbWriteSql('SELECT * FROM users'), 'additive');
  assert.equal(classifyDbWriteSql('SELECT * FROM information_schema.columns'), 'additive');
  assert.equal(classifyDbWriteSql('EXPLAIN ANALYZE SELECT * FROM users'), 'additive');
  assert.equal(classifyDbWriteSql('SHOW search_path'), 'additive');
  assert.equal(classifyDbWriteSql('SET statement_timeout = 5000'), 'additive');
  assert.equal(classifyDbWriteSql('VACUUM users'), 'additive');
});

test('classifyDbWriteSql auto-approves additive inserts and creates', () => {
  assert.equal(classifyDbWriteSql('INSERT INTO users (name) VALUES (\'Ada\')'), 'additive');
  assert.equal(classifyDbWriteSql('CREATE TABLE users (id uuid primary key)'), 'additive');
  assert.equal(classifyDbWriteSql('CREATE INDEX idx_users_email ON users(email)'), 'additive');
  assert.equal(classifyDbWriteSql('CREATE FUNCTION touch_user() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql'), 'additive');
  assert.equal(classifyDbWriteSql('COMMENT ON TABLE users IS \'safe metadata\''), 'additive');
});

test('classifyDbWriteSql auto-approves additive alter table actions', () => {
  assert.equal(classifyDbWriteSql('ALTER TABLE users ADD COLUMN last_seen_at timestamptz'), 'additive');
  assert.equal(classifyDbWriteSql('ALTER TABLE users ADD CONSTRAINT users_email_unique UNIQUE (email)'), 'additive');
});

test('classifyDbWriteSql auto-approves grant/revoke (permission changes, not data loss)', () => {
  assert.equal(classifyDbWriteSql('GRANT SELECT ON users TO app_user'), 'additive');
  assert.equal(classifyDbWriteSql('REVOKE SELECT ON users FROM app_user'), 'additive');
});

test('classifyDbWriteSql gates destructive statements', () => {
  assert.equal(classifyDbWriteSql('DELETE FROM users WHERE id = 1'), 'gated');
  assert.equal(classifyDbWriteSql('DELETE FROM users'), 'gated');
  assert.equal(classifyDbWriteSql('DROP TABLE users'), 'gated');
  assert.equal(classifyDbWriteSql('DROP INDEX idx_users_email'), 'gated');
  assert.equal(classifyDbWriteSql('DROP SCHEMA public CASCADE'), 'gated');
  assert.equal(classifyDbWriteSql('TRUNCATE TABLE users'), 'gated');
  assert.equal(classifyDbWriteSql('UPDATE users SET role = \'admin\''), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE users DROP COLUMN email'), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE users RENAME COLUMN email TO contact_email'), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE users ALTER COLUMN age TYPE text'), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE users ALTER COLUMN email SET NOT NULL'), 'gated');
});

test('classifyDbWriteSql auto-approves scoped updates, gates full-table updates', () => {
  assert.equal(classifyDbWriteSql('UPDATE users SET name = \'Grace\' WHERE id = 42'), 'additive');
  assert.equal(classifyDbWriteSql('UPDATE users SET name = \'where is text\' WHERE id = 42'), 'additive');
  assert.equal(classifyDbWriteSql('UPDATE users SET role = roles.name FROM roles WHERE users.role_id = roles.id'), 'additive');
  assert.equal(classifyDbWriteSql('UPDATE users SET name = \'where only in string\''), 'gated');
});

test('classifyDbWriteSql ignores destructive keywords inside identifiers', () => {
  assert.equal(classifyDbWriteSql('SELECT * FROM delete_log'), 'additive');
  assert.equal(classifyDbWriteSql('INSERT INTO delete_log (msg) VALUES (\'x\')'), 'additive');
  assert.equal(classifyDbWriteSql('SELECT * FROM drop_history WHERE id = 1'), 'additive');
});

test('classifyDbWriteSql ignores destructive keywords in comments and string literals', () => {
  assert.equal(classifyDbWriteSql('-- DROP TABLE users\nINSERT INTO users (name) VALUES (\'Ada\')'), 'additive');
  assert.equal(classifyDbWriteSql('/* DELETE FROM users */ UPDATE users SET name = \'Ada\' WHERE id = 1'), 'additive');
  assert.equal(classifyDbWriteSql('/* DROP TABLE users */'), 'additive');
  assert.equal(classifyDbWriteSql('INSERT INTO log (msg) VALUES (\'DROP TABLE users\')'), 'additive');
});

test('classifyDbWriteSql auto-approves ALTER TABLE DROP CONSTRAINT/INDEX/DEFAULT (schema-only)', () => {
  assert.equal(classifyDbWriteSql('ALTER TABLE nodes DROP CONSTRAINT nodes_account_name_unique'), 'additive');
  assert.equal(classifyDbWriteSql('ALTER TABLE nodes DROP CONSTRAINT IF EXISTS nodes_account_name_unique'), 'additive');
  assert.equal(classifyDbWriteSql('ALTER TABLE users DROP INDEX idx_email'), 'additive');
  assert.equal(classifyDbWriteSql('ALTER TABLE users ALTER COLUMN created_at DROP DEFAULT'), 'additive');
});

test('classifyDbWriteSql gates ALTER TABLE DROP COLUMN and RENAME (data loss risk)', () => {
  assert.equal(classifyDbWriteSql('ALTER TABLE nodes DROP COLUMN email'), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE nodes RENAME COLUMN old_name TO new_name'), 'gated');
  assert.equal(classifyDbWriteSql('ALTER TABLE nodes RENAME TO new_nodes'), 'gated');
});

test('classifyDbWriteSql handles multi-statement batches', () => {
  // No destructive statement → auto-approve.
  assert.equal(classifyDbWriteSql('INSERT INTO users (name) VALUES (\'Ada\'); INSERT INTO users (name) VALUES (\'Grace\')'), 'additive');
  // One destructive statement among safe ones → gate.
  assert.equal(classifyDbWriteSql('INSERT INTO users (name) VALUES (\'Ada\'); DROP TABLE users'), 'gated');
  assert.equal(classifyDbWriteSql('SELECT 1; DELETE FROM users'), 'gated');
  assert.equal(classifyDbWriteSql('UPDATE users SET x = 1 WHERE id = 1; TRUNCATE logs'), 'gated');
  // Semicolons inside string literals are not statement separators.
  assert.equal(classifyDbWriteSql('UPDATE users SET note = \'hello; where\' WHERE id = 1'), 'additive');
});

test('classifyDbWriteSql auto-approves empty / comment-only input', () => {
  assert.equal(classifyDbWriteSql(''), 'additive');
  assert.equal(classifyDbWriteSql('   '), 'additive');
});
