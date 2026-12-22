// #8046 — a slow `sqlite-transaction:*` blocked section names where its time
// went: lock (BEGIN incl. busy wait), body (the caller's function), finish
// (COMMIT/ROLLBACK). A 24.6 s block on 2026-10-06 could not be attributed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDatabase } from '../src/db-driver.js';
import { configureBlockedSections, getBlockedSections, resetBlockedSectionsForTest } from '../src/blocked-section-recorder.js';

const spin = ms => { const until = performance.now() + ms; while (performance.now() < until) { /* hold the thread */ } };
const phases = owner => Object.fromEntries([...owner.matchAll(/(lock|body|finish)=(\d+|none)/g)].map(m => [m[1], m[2] === 'none' ? 'none' : Number(m[2])]));

function withDatabase(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-txn-phases-8046-'));
  const db = getDatabase(join(dir, 'probe.db'), { queueHistory: false });
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (v INTEGER)');
    resetBlockedSectionsForTest();
    configureBlockedSections({ minDurationMs: 50 });
    return fn(db, dir);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    resetBlockedSectionsForTest();
  }
}

const sqliteSections = () => getBlockedSections(0, performance.now() + 1).filter(s => s.owner.startsWith('sqlite-transaction:'));

test('#8046 a slow body is attributed to body, not lock or finish', () => withDatabase(db => {
  db.transaction(() => { db.prepare('INSERT INTO t VALUES (1)').run(); spin(120); }).immediate();
  const [section] = sqliteSections();
  assert.ok(section, 'slow transaction recorded');
  assert.match(section.owner, /^sqlite-transaction:immediate lock=\d+ms body=\d+ms finish=\d+ms$/);
  const p = phases(section.owner);
  assert.ok(p.body >= 100, section.owner);
  assert.ok(p.lock < 50 && p.finish < 50, section.owner);
}));

test('#8046 a busy BEGIN is attributed to lock with body=none', () => withDatabase((db, dir) => {
  const holder = getDatabase(join(dir, 'probe.db'), { queueHistory: false });
  const waiter = getDatabase(join(dir, 'probe.db'), { queueHistory: false, timeout: 150 });
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.throws(() => waiter.transaction(() => waiter.prepare('INSERT INTO t VALUES (2)').run()).immediate(), /busy|locked/i);
    holder.exec('ROLLBACK');
  } finally { holder.close(); waiter.close(); }
  const [section] = sqliteSections();
  assert.ok(section, 'busy wait recorded');
  const p = phases(section.owner);
  assert.equal(p.body, 'none', section.owner);
  assert.ok(p.lock >= 100, section.owner);
}));

test('#8046 nested transactions keep their own phase frames', () => withDatabase(db => {
  const inner = db.transaction(() => { spin(80); });
  db.transaction(() => { spin(60); inner(); spin(60); }).immediate();
  const owners = sqliteSections().map(s => s.owner);
  const outer = owners.find(o => o.startsWith('sqlite-transaction:immediate'));
  const nested = owners.find(o => o.startsWith('sqlite-transaction:default'));
  assert.ok(outer && nested, JSON.stringify(owners));
  assert.ok(phases(outer).body >= 180, outer);
  assert.ok(phases(nested).body >= 70 && phases(nested).body < 150, nested);
}));
