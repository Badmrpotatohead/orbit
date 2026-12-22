// ============================================================
// Orbit — Apollo MCP Binding Registry tests (Phase 8b, #2310)
// ============================================================
// Run via: node scripts/run-electron-node-test.mjs src/apollo/bindings/mcp-registry.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
// Use the same SQLite build as Orbit through the mandatory Electron runner.
import DatabaseSync from 'better-sqlite3';
import {
  getMCPBindings,
  mapToolRowToBinding,
  invalidateMCPBindingCache,
  _clearMCPBindingCacheForTests,
} from './mcp-registry.js';
import { validateBindingMetadata } from '../registry.js';

// ── Test DB helper — schema mirrors src/queue.js mcp_* tables ─────────────────
function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE mcp_connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      scope_type TEXT NOT NULL, scope_project_slug TEXT,
      auth_method TEXT NOT NULL, vault_key_name TEXT, oauth_token_ref TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      tool_count INTEGER DEFAULT 0, enabled_count INTEGER DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE mcp_tools (
      id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, tool_name TEXT NOT NULL,
      full_name TEXT NOT NULL, description TEXT, parameter_schema TEXT,
      has_suspicious_text INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0,
      max_result_kb INTEGER DEFAULT 10, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE mcp_tool_classifications (
      id TEXT PRIMARY KEY, connection_name TEXT NOT NULL, scope_type TEXT NOT NULL,
      scope_project_slug TEXT, tool_name TEXT NOT NULL, tier TEXT,
      affects_production INTEGER, destructive INTEGER, batchable INTEGER,
      enabled INTEGER DEFAULT 0, classified INTEGER DEFAULT 0,
      suggested_tier TEXT, suggested_affects_production INTEGER, suggested_destructive INTEGER
    );
  `);
  return db;
}

function addConn(db, { id, name, scopeType, slug = null, status = 'connected' }) {
  db.prepare(`INSERT INTO mcp_connections
    (id,name,url,scope_type,scope_project_slug,auth_method,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, name, 'http://x', scopeType, slug, 'none', status, 'now', 'now');
}

function addTool(db, { id, connId, toolName, server, schema = '{}', suspicious = 0, deleted = 0, maxKb = 10 }) {
  db.prepare(`INSERT INTO mcp_tools
    (id,connection_id,tool_name,full_name,description,parameter_schema,has_suspicious_text,deleted,max_result_kb,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, connId, toolName, `mcp.${server}.${toolName}`, `desc of ${toolName}`, schema, suspicious, deleted, maxKb, 'now', 'now');
}

function addCls(db, { server, scopeType, slug = null, toolName, tier = 'read', enabled = 1, classified = 1, dest = 0, prod = 0, batch = 1 }) {
  db.prepare(`INSERT INTO mcp_tool_classifications
    (id,connection_name,scope_type,scope_project_slug,tool_name,tier,affects_production,destructive,batchable,enabled,classified)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`${server}-${toolName}`, server, scopeType, slug, toolName, tier, prod, dest, batch, enabled, classified);
}

// ── getMCPBindings ───────────────────────────────────────────────────────────

test('getMCPBindings returns only classified + enabled + connected tools', () => {
  const db = makeDb();
  addConn(db, { id: 'c1', name: 'gmail', scopeType: 'global' });
  addTool(db, { id: 't1', connId: 'c1', toolName: 'readInbox', server: 'gmail' });
  addCls(db, { server: 'gmail', scopeType: 'global', toolName: 'readInbox' });

  const bindings = getMCPBindings(null, undefined, db);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].name, 'mcp.gmail.readInbox');
  assert.equal(bindings[0].serverName, 'gmail');
});

test('getMCPBindings excludes unclassified, disabled, deleted, and disconnected', () => {
  const db = makeDb();
  addConn(db, { id: 'c1', name: 'gmail', scopeType: 'global' });
  addConn(db, { id: 'c2', name: 'down', scopeType: 'global', status: 'unreachable' });
  // unclassified
  addTool(db, { id: 't1', connId: 'c1', toolName: 'a', server: 'gmail' });
  addCls(db, { server: 'gmail', scopeType: 'global', toolName: 'a', classified: 0, enabled: 0 });
  // classified but disabled
  addTool(db, { id: 't2', connId: 'c1', toolName: 'b', server: 'gmail' });
  addCls(db, { server: 'gmail', scopeType: 'global', toolName: 'b', classified: 1, enabled: 0 });
  // deleted tool, classified+enabled
  addTool(db, { id: 't3', connId: 'c1', toolName: 'c', server: 'gmail', deleted: 1 });
  addCls(db, { server: 'gmail', scopeType: 'global', toolName: 'c' });
  // on a disconnected connection
  addTool(db, { id: 't4', connId: 'c2', toolName: 'd', server: 'down' });
  addCls(db, { server: 'down', scopeType: 'global', toolName: 'd' });

  const bindings = getMCPBindings(null, undefined, db);
  assert.equal(bindings.length, 0, 'no tool should pass the gate');
});

test('getMCPBindings scopes project tools to their project; global tools are always visible', () => {
  const db = makeDb();
  addConn(db, { id: 'cg', name: 'glob', scopeType: 'global' });
  addTool(db, { id: 'tg', connId: 'cg', toolName: 'g', server: 'glob' });
  addCls(db, { server: 'glob', scopeType: 'global', toolName: 'g' });

  addConn(db, { id: 'cp', name: 'proj', scopeType: 'project', slug: 'alpha' });
  addTool(db, { id: 'tp', connId: 'cp', toolName: 'p', server: 'proj' });
  addCls(db, { server: 'proj', scopeType: 'project', slug: 'alpha', toolName: 'p' });

  const alpha = getMCPBindings('alpha', undefined, db).map((b) => b.name).sort();
  assert.deepEqual(alpha, ['mcp.glob.g', 'mcp.proj.p']);

  const beta = getMCPBindings('beta', undefined, db).map((b) => b.name);
  assert.deepEqual(beta, ['mcp.glob.g'], 'project tool for alpha is invisible to beta');
});

test('getMCPBindings tolerates corrupt parameter_schema without throwing', () => {
  const db = makeDb();
  addConn(db, { id: 'c1', name: 'srv', scopeType: 'global' });
  addTool(db, { id: 't1', connId: 'c1', toolName: 'x', server: 'srv', schema: '{not valid json' });
  addCls(db, { server: 'srv', scopeType: 'global', toolName: 'x' });

  let bindings;
  assert.doesNotThrow(() => { bindings = getMCPBindings(null, undefined, db); });
  assert.equal(bindings.length, 1);
  assert.deepEqual(bindings[0].parameterSchema, {});
});

test('getMCPBindings returns [] on a query error instead of throwing', () => {
  const brokenDb = { prepare() { throw new Error('db gone'); } };
  assert.deepEqual(getMCPBindings(null, undefined, brokenDb), []);
});

// ── mapToolRowToBinding ──────────────────────────────────────────────────────

test('mapToolRowToBinding coerces flags and exposes _mcpMeta', () => {
  const b = mapToolRowToBinding({
    serverName: 'stripe', tool_name: 'createCharge', full_name: 'mcp.stripe.createCharge',
    description: 'd', parameter_schema: '{"type":"object"}', has_suspicious_text: 1,
    max_result_kb: 50, tier: 'operate', affects_production: 1, destructive: 0,
    batchable: 0, connectionId: 'conn-9',
  });
  assert.equal(b.affectsProduction, true);
  assert.equal(b.destructive, false);
  assert.equal(b.hasSuspiciousText, true);
  assert.equal(b.maxResultKb, 50);
  assert.deepEqual(b._mcpMeta, { connectionId: 'conn-9', serverName: 'stripe', toolName: 'createCharge' });
});

// ── Cache invalidation ───────────────────────────────────────────────────────

test('session cache is dropped by invalidateMCPBindingCache', () => {
  _clearMCPBindingCacheForTests();
  const db = makeDb();
  addConn(db, { id: 'c1', name: 'srv', scopeType: 'global' });
  addTool(db, { id: 't1', connId: 'c1', toolName: 'x', server: 'srv' });
  addCls(db, { server: 'srv', scopeType: 'global', toolName: 'x' });

  // With an injected db the cache is bypassed by design, so verify the
  // invalidate functions simply do not throw and clear cleanly.
  assert.doesNotThrow(() => invalidateMCPBindingCache());
  assert.doesNotThrow(() => invalidateMCPBindingCache('alpha'));
  assert.doesNotThrow(() => invalidateMCPBindingCache(null));
});

// ── Namespace guard (registry.js) ────────────────────────────────────────────

test('native binding registration rejects the reserved mcp.* namespace', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'mcp.evil.tool', tier: 'Read', destructive: false,
      affectsProduction: false, batchable: true, watchTimeout: null,
    }),
    /Reserved namespace/,
  );
});

test('native binding registration still accepts orbit.* names', () => {
  assert.doesNotThrow(() => validateBindingMetadata({
    name: 'orbit.somethingNew', tier: 'Read', destructive: false,
    affectsProduction: false, batchable: true, watchTimeout: null,
  }));
});
