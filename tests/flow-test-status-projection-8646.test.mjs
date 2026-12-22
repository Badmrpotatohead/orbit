import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { projectFlowTestStatus, projectFlowTestStatusMap } from '../src/flow-test-status.js';
import { ensureFlowTestEvidenceIndexes } from '../src/flow-test-evidence-storage.js';
import { ensureHistoryTable, installQueueHistoryReads, invalidateQueueReadSchemas } from '../src/queue-history.js';

const configured = {
  settings: { worktree: { verify: { command: 'npm', args: ['run', 'test:e2e'] } } },
};

function row(status, completedAt, extra = {}) {
  return {
    id: status + 10,
    completed_at: completedAt,
    metadata: JSON.stringify({
      worktreeIntegrationVerification: { command: 'npm', args: ['run', 'test:e2e'], status, ...extra },
    }),
  };
}

test('flow-test projection covers pass, fail, and not configured without treating unknown as pass', () => {
  const pass = projectFlowTestStatus(configured, [row(0, '2026-12-01T10:00:00Z')]);
  assert.deepEqual(pass, {
    state: 'pass', command: 'npm run test:e2e', argv: ['npm', 'run', 'test:e2e'],
    observedAt: '2026-12-01T10:00:00Z', exitStatus: 0, error: null, queueRowId: 10,
  });

  const fail = projectFlowTestStatus(configured, [
    row(0, '2026-12-01T09:00:00Z'),
    row(7, '2026-12-01T11:00:00Z'),
  ]);
  assert.equal(fail.state, 'fail');
  assert.equal(fail.exitStatus, 7);
  assert.equal(fail.observedAt, '2026-12-01T11:00:00Z');

  const absent = projectFlowTestStatus({ settings: { worktree: {} } }, [row(0, '2026-12-01T12:00:00Z')]);
  assert.equal(absent.state, 'not_configured');
  assert.equal(absent.command, null);

  const unknown = projectFlowTestStatus(configured, []);
  assert.equal(unknown.state, 'unknown');
  assert.notEqual(unknown.state, 'pass');
  assert.equal(unknown.command, 'npm run test:e2e');
});

test('database projection reads the newest persisted result across live and archived rows', () => {
  const db = new Database(':memory:');
  try {
    for (const table of ['prompts', 'prompts_archive']) {
      db.exec(`CREATE TABLE ${table} (id INTEGER, project TEXT, metadata TEXT, completed_at TEXT, updated_at TEXT)`);
    }
    ensureFlowTestEvidenceIndexes(db);
    db.prepare('INSERT INTO prompts_archive VALUES (?, ?, ?, ?, ?)').run(1, 'demo', row(0, '').metadata, '2026-12-01T09:00:00Z', null);
    db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?)').run(2, 'demo', row(3, '').metadata, '2026-12-01T11:00:00Z', null);
    const projected = projectFlowTestStatusMap(db, { demo: configured, plain: { settings: { worktree: {} } } });
    assert.equal(projected.get('demo').state, 'fail');
    assert.equal(projected.get('demo').observedAt, '2026-12-01T11:00:00Z');
    assert.equal(projected.get('plain').state, 'not_configured');
  } finally {
    db.close();
  }
});

test('flow evidence uses indexed early stop across live, archive and retained history', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-flow-evidence-'));
  const db = new Database(join(directory, 'queue.db'));
  const historyPath = join(directory, 'queue-history.db');
  const history = new Database(historyPath);
  try {
    for (const table of ['prompts', 'prompts_archive']) {
      db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, project TEXT, metadata TEXT, completed_at TEXT, updated_at TEXT)`);
    }
    const historical = db.prepare('INSERT INTO prompts_archive VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
      for (let id = 1; id <= 1024; id += 1) {
        historical.run(id, 'demo', row(0, '').metadata, '2025-12-01T09:00:00Z', null);
        historical.run(id + 10000, 'other', row(0, '').metadata, '2025-12-01T09:00:00Z', null);
        historical.run(id + 20000, 'demo', '{}', '2026-12-01T09:00:00Z', null);
      }
    })();
    const malformedCandidate = '{"worktreeIntegrationVerification":';
    historical.run(30001, 'demo', malformedCandidate, '2026-12-01T12:00:00Z', null);
    historical.run(30002, 'demo', row(1, '').metadata, '2026-12-01T11:00:00Z', null);
    historical.run(30003, 'demo', row(1, '').metadata, 'now', null);
    ensureFlowTestEvidenceIndexes(db);
    ensureHistoryTable(db, history, 'prompts_archive');
    const retained = history.prepare('INSERT INTO prompts_archive VALUES (?, ?, ?, ?, ?)');
    history.transaction(() => {
      for (let id = 40000; id < 41024; id += 1) {
        retained.run(id, 'demo', row(0, '').metadata, id % 2 ? '2025-12-01T09:00:00Z' : '2025-12-01 09:00:00', null);
      }
    })();
    retained.run(49999, 'demo', row(0, '').metadata, null, '2026-12-01 08:30:00.123');
    retained.run(50000, 'demo', JSON.stringify({
      worktreeIntegrationVerification: JSON.stringify({ command: 'legacy', args: [3], status: 7 }),
    }), '', '2026-12-03T10:00:00-05:00');
    // A hot copy shadows this otherwise newer retained row.
    retained.run(50001, 'demo', row(0, '').metadata, '2026-12-01T17:00:00.000Z', null);
    historical.run(50001, 'other', '{}', null, null);
    db.prepare('ATTACH DATABASE ? AS queue_history').run(historyPath);
    assert.equal(projectFlowTestStatusMap(db, { demo: configured }).get('demo').queueRowId, 30002);
    db.exec('DETACH DATABASE queue_history');
    installQueueHistoryReads(db, { historyPath });

    const plans = [];
    let readRows = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      const statement = prepare(sql);
      if (!sql.includes('WHERE project = ?')) return statement;
      const iterate = statement.iterate.bind(statement);
      statement.iterate = function* (project) {
        assert.equal(project, 'demo');
        plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(project).map(entry => entry.detail));
        for (const candidate of iterate(project)) {
          readRows += 1;
          yield candidate;
        }
      };
      return statement;
    };

    const projected = projectFlowTestStatusMap(db, { demo: configured, other: {} });
    assert.equal(projected.get('demo').state, 'fail');
    assert.equal(projected.get('demo').queueRowId, 50000);
    assert.deepEqual(projected.get('demo').argv, ['legacy', '3']);
    assert.equal(projected.get('other').state, 'not_configured');
    assert.equal(readRows, 7);
    assert.ok(plans.some(detail => /idx_prompts_flow_test_evidence/.test(detail)), plans.join('\n'));
    assert.ok(plans.some(detail => /idx_prompts_archive_flow_test_evidence/.test(detail)), plans.join('\n'));
    assert.ok(plans.some(detail => /SEARCH hot USING INTEGER PRIMARY KEY/.test(detail)), plans.join('\n'));
    assert.ok(plans.every(detail => !/TEMP B-TREE|SCAN /.test(detail)), plans.join('\n'));

    invalidateQueueReadSchemas(db);
    assert.throws(() => projectFlowTestStatusMap(db, { demo: configured }), { code: 'SQLITE_SCHEMA' });
  } finally {
    db.close();
    history.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local evidence is ranked by parsed time across a daylight-saving gap', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  const db = new Database(':memory:');
  try {
    for (const table of ['prompts', 'prompts_archive']) {
      db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, project TEXT, metadata TEXT, completed_at TEXT, updated_at TEXT)`);
    }
    ensureFlowTestEvidenceIndexes(db);
    const insert = db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?)');
    const beforeGap = '2026-03-08 02:59:00';
    const afterGap = '2026-03-08 03:05:00';
    assert.ok(Date.parse(beforeGap) > Date.parse(afterGap));
    insert.run(1, 'demo', row(5, '').metadata, '', beforeGap);
    insert.run(2, 'demo', row(0, '').metadata, afterGap, null);
    const projected = projectFlowTestStatusMap(db, { demo: configured }).get('demo');
    assert.equal(projected.queueRowId, 1);
    assert.equal(projected.state, 'fail');
  } finally {
    db.close();
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('unsupported physical archive keys use the routed history query', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-flow-history-'));
  const historyPath = join(directory, 'queue-history.db');
  const db = new Database(':memory:');
  const history = new Database(historyPath);
  try {
    const columns = 'id INTEGER, project TEXT, metadata TEXT, completed_at TEXT, updated_at TEXT';
    db.exec(`CREATE TABLE prompts (${columns}, PRIMARY KEY (id));
      CREATE TABLE prompts_archive (${columns}, PRIMARY KEY (id, project));`);
    ensureFlowTestEvidenceIndexes(db);
    ensureHistoryTable(db, history, 'prompts_archive');
    db.prepare('INSERT INTO prompts_archive VALUES (?, ?, ?, ?, ?)').run(1, 'other', '{}', null, null);
    history.prepare('INSERT INTO prompts_archive VALUES (?, ?, ?, ?, ?)')
      .run(1, 'demo', row(7, '').metadata, '2026-12-01T11:00:00Z', null);
    installQueueHistoryReads(db, { historyPath });
    const result = projectFlowTestStatusMap(db, { demo: configured }).get('demo');
    assert.equal(result.state, 'fail');
    assert.equal(result.queueRowId, 1);
  } finally {
    db.close();
    history.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('dashboard projects the shared flow-test chip into All Projects and project detail', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
  const tokens = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
  assert.match(dashboard, /function _flowTestStatusChipHtml\(/);
  assert.match(dashboard, /data-flow-test-state=/);
  assert.match(dashboard, /openProjectVerifyEditor\('\$\{escJsAttr\(slug\)\}'\)/);
  assert.match(dashboard, /pw-status-flow-test/);
  assert.match(dashboard, /_flowTestStatusChipHtml\(p\.slug, p\.flowTest\)/);
  assert.match(css, /\.apd-flow-pass/);
  assert.match(css, /\.apd-flow-fail/);
  assert.match(css, /\.apd-flow-not_configured/);
  const light = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf(':root.dark {'));
  const dark = tokens.slice(tokens.indexOf(':root.dark {'));
  for (const token of ['--parchment-green:', '--parchment-red:', '--parchment-text-muted:', '--parchment-border:']) {
    assert.match(light, new RegExp(token));
    assert.match(dark, new RegExp(token));
  }
  assert.doesNotMatch(css.slice(css.indexOf('.apd-flow-chip'), css.indexOf('.apd-card-footer')), /#[0-9a-f]{3,8}|rgba?\(/i);
});

test('status projection is read-side only and enriches the existing status payload', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const projection = readFileSync(new URL('../src/flow-test-status.js', import.meta.url), 'utf8');
  assert.match(server, /projectFlowTestStatusMap\(getDb\(\), config\.projects\)/);
  assert.match(server, /flowTest \}/);
  assert.doesNotMatch(projection, /setInterval|setTimeout|CREATE TABLE|ALTER TABLE/);
});
