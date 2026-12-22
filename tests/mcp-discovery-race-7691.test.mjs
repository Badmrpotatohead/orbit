import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { createMcpDiscoveryCoordinator } from '../src/mcp-discovery.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function createControlledManager() {
  const operations = [];
  return {
    operations,
    disconnects: [],
    connect(connection) {
      const operation = {
        connection,
        connect: deferred(),
        discovery: deferred(),
        ready: false,
        discovering: false,
      };
      operations.push(operation);
      return operation.connect.promise.then(() => {
        operation.ready = true;
        return operation;
      });
    },
    discoverTools() {
      const operation = operations.find((candidate) => candidate.ready && !candidate.discovering);
      assert.ok(operation, 'a resolved connect must own each discovery');
      operation.discovering = true;
      return operation.discovery.promise;
    },
    async disconnect(connectionId) {
      this.disconnects.push(connectionId);
    },
  };
}

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE mcp_connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_project_slug TEXT,
      auth_method TEXT NOT NULL,
      status TEXT NOT NULL,
      tool_count INTEGER NOT NULL DEFAULT 0,
      enabled_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE mcp_tools (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      full_name TEXT NOT NULL,
      description TEXT NOT NULL,
      parameter_schema TEXT,
      has_suspicious_text INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      max_result_kb INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(connection_id, tool_name)
    );
    CREATE TABLE mcp_tool_classifications (
      id TEXT PRIMARY KEY,
      connection_name TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_project_slug TEXT,
      tool_name TEXT NOT NULL,
      tier TEXT,
      affects_production INTEGER,
      destructive INTEGER,
      batchable INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      classified INTEGER NOT NULL,
      suggested_tier TEXT,
      suggested_affects_production INTEGER,
      suggested_destructive INTEGER,
      UNIQUE(connection_name, scope_type, scope_project_slug, tool_name)
    );
  `);
  db.prepare(
    `INSERT INTO mcp_connections
      (id, name, url, scope_type, scope_project_slug, auth_method, status, updated_at)
     VALUES ('conn-1', 'server', 'https://example.test/mcp', 'global', NULL, 'none', 'connected', 'seed')`,
  ).run();
  db.prepare(
    `INSERT INTO mcp_tools
      (id, connection_id, tool_name, full_name, description, parameter_schema,
       has_suspicious_text, deleted, max_result_kb, created_at, updated_at)
     VALUES ('tool-stable', 'conn-1', 'stable', 'mcp.server.stable', 'seed', NULL, 0, 0, 10, 'seed', 'seed')`,
  ).run();
  db.prepare(
    `INSERT INTO mcp_tool_classifications
      (id, connection_name, scope_type, scope_project_slug, tool_name, tier,
       affects_production, destructive, batchable, enabled, classified,
       suggested_tier, suggested_affects_production, suggested_destructive)
     VALUES ('class-stable', 'server', 'global', NULL, 'stable', 'operate', 1, 1, 0, 1, 1, 'read', NULL, NULL)`,
  ).run();
  return db;
}

function createHarness() {
  const db = createDb();
  const manager = createControlledManager();
  const events = [];
  const invalidations = [];
  let tick = 0;
  const coordinator = createMcpDiscoveryCoordinator({
    getDatabase: () => db,
    connectionManager: manager,
    invalidateConnection: (connection) => invalidations.push(connection.id),
    publishEvent: (event) => events.push(event),
    writeLog() {},
    clock: () => `tick-${++tick}`,
  });
  return { db, manager, events, invalidations, coordinator };
}

test('newer discovery wins when concurrent refreshes complete out of order', async () => {
  const { db, manager, events, invalidations, coordinator } = createHarness();
  const older = coordinator.run('conn-1');
  manager.operations[0].connect.resolve();
  await nextTurn();

  const newer = coordinator.run('conn-1');
  manager.operations[1].connect.resolve();
  await nextTurn();
  manager.operations[1].discovery.resolve([
    { name: 'stable', description: 'send newest', inputSchema: { type: 'object' } },
    { name: 'fresh', description: 'fresh tool', inputSchema: null },
  ]);
  await newer;

  manager.operations[0].discovery.resolve([
    { name: 'stable', description: 'legacy response', inputSchema: null },
  ]);
  await older;

  const tools = db.prepare(
    `SELECT tool_name, description, deleted FROM mcp_tools ORDER BY tool_name`,
  ).all();
  assert.deepEqual(tools, [
    { tool_name: 'fresh', description: 'fresh tool', deleted: 0 },
    { tool_name: 'stable', description: 'send newest', deleted: 0 },
  ]);
  const stableClassification = db.prepare(
    `SELECT tier, affects_production, destructive, enabled, classified,
            suggested_affects_production
     FROM mcp_tool_classifications WHERE id = 'class-stable'`,
  ).get();
  assert.deepEqual(stableClassification, {
    tier: 'operate',
    affects_production: 1,
    destructive: 1,
    enabled: 1,
    classified: 1,
    suggested_affects_production: 1,
  });
  assert.equal(db.prepare(`SELECT status FROM mcp_connections WHERE id = 'conn-1'`).get().status, 'connected');
  assert.deepEqual(invalidations, ['conn-1']);
  assert.deepEqual(events.map((event) => `${event.status}:${event.toolCount ?? ''}`), [
    'discovering:',
    'discovering:',
    'connected:2',
  ]);
});

test('older discovery failure cannot replace a newer connected status or event', async () => {
  const { db, manager, events, invalidations, coordinator } = createHarness();
  const older = coordinator.run('conn-1');
  manager.operations[0].connect.resolve();
  await nextTurn();

  const newer = coordinator.run('conn-1');
  manager.operations[1].connect.resolve();
  await nextTurn();
  manager.operations[1].discovery.resolve([
    { name: 'stable', description: 'newest', inputSchema: null },
  ]);
  await newer;

  const staleFailure = new Error('expired credentials');
  staleFailure.category = 'auth_error';
  manager.operations[0].discovery.reject(staleFailure);
  await older;

  assert.equal(db.prepare(`SELECT status FROM mcp_connections WHERE id = 'conn-1'`).get().status, 'connected');
  assert.equal(db.prepare(`SELECT description FROM mcp_tools WHERE id = 'tool-stable'`).get().description, 'newest');
  assert.deepEqual(invalidations, ['conn-1']);
  assert.deepEqual(events.map((event) => event.status), [
    'discovering',
    'discovering',
    'connected',
  ]);
});

test('delete during discovery prevents stale rows, invalidation, and completion events', async () => {
  const { db, manager, events, invalidations, coordinator } = createHarness();
  const running = coordinator.run('conn-1');
  manager.operations[0].connect.resolve();
  await nextTurn();

  coordinator.cancel('conn-1');
  await manager.disconnect('conn-1');
  db.prepare(`DELETE FROM mcp_tools WHERE connection_id = 'conn-1'`).run();
  db.prepare(`DELETE FROM mcp_connections WHERE id = 'conn-1'`).run();
  manager.operations[0].discovery.resolve([
    { name: 'resurrected', description: 'must not persist', inputSchema: null },
  ]);
  await running;

  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM mcp_connections`).get().count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM mcp_tools`).get().count, 0);
  assert.deepEqual(
    db.prepare(`SELECT id, enabled, classified FROM mcp_tool_classifications ORDER BY id`).all(),
    [{ id: 'class-stable', enabled: 1, classified: 1 }],
  );
  assert.deepEqual(invalidations, []);
  assert.deepEqual(events.map((event) => event.status), ['discovering']);
  assert.deepEqual(manager.disconnects, ['conn-1']);
});
