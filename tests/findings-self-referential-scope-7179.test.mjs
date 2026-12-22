import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createFindingsToolCategory } from '../src/mcp-tools/findings.js';
import {
  filterSelfReferentialOrbitMcpTools,
  isSelfReferentialOrbitMcpAllowedTool,
} from '../src/orbit-mcp-access.js';

function body(result) {
  return JSON.parse(result.content[0].text);
}

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      claimed_by TEXT,
      cwd_override TEXT
    );
    INSERT INTO prompts (id, project, claimed_by, cwd_override)
    VALUES (11, 'orbit', 'codex', 'C:/worktrees/orbit-run');
  `);
  const category = createFindingsToolCategory({
    getDb: () => db,
    readRunHead: () => 'a'.repeat(40),
  });
  return { db, category };
}

const finding = (overrides = {}) => ({
  assertion: 'Self-referential Orbit sessions can record findings.',
  kind: 'constraint',
  scope: 'project',
  evidence: [{ path: 'src/mcp-tools/findings.js', commit: 'a'.repeat(40) }],
  ...overrides,
});

// #7179 — a self-referential Orbit session (an agent working on Orbit itself)
// authenticates with the cooperative read-only headers, not a project bearer
// token. mcp-server.js resolves sessionProjectSlug to the fixed "orbit" slug
// for that case; this context object is what that resolution produces.
function selfReferentialContext(overrides = {}) {
  return {
    sessionProjectSlug: 'orbit',
    mcpSessionId: 'session-self-referential',
    options: {
      selfReferentialOrbitReadOnly: true,
      authorization: { authority: 'self-referential-read-only', credentialKind: 'cooperative-headers', accountId: null, requestedProject: 'orbit', reason: 'cooperative self headers' },
    },
    ...overrides,
  };
}

function unscopedContext() {
  return {
    sessionProjectSlug: null,
    mcpSessionId: 'session-unscoped',
    options: {
      selfReferentialOrbitReadOnly: false,
      authorization: { authority: 'unauthenticated', credentialKind: 'none', accountId: null, requestedProject: null, reason: 'no valid credential' },
    },
  };
}

test('self-referential Orbit session can add a finding for an orbit-project run', async () => {
  const { db, category } = fixture();
  const context = selfReferentialContext();
  const added = await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  assert.equal(added.isError, undefined);
  const addedBody = body(added);
  assert.equal(addedBody.project, 'orbit');
  assert.equal(addedBody.findings[0].matched, false);
  assert.equal(db.prepare('SELECT count(*) AS count FROM project_findings').get().count, 1);
  assert.equal(db.prepare('SELECT project FROM project_findings').get().project, 'orbit');
  db.close();
});

test('self-referential Orbit session supplying a different project gets project_scope_mismatch', async () => {
  const { db, category } = fixture();
  const context = selfReferentialContext();
  const result = await category.execute('orbit_findings_add', {
    project: 'cadenze', run_id: 11, findings: [finding()],
  }, context);
  assert.equal(result.isError, true);
  const resultBody = body(result);
  assert.equal(resultBody.code, 'project_scope_mismatch');
  assert.match(resultBody.error, /cadenze/);
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'project_findings'").get().count, 0);
  db.close();
});

test('unauthenticated context gets project_scope_required with error text naming its authority', async () => {
  const { db, category } = fixture();
  const result = await category.execute('orbit_findings_search', { query: 'anything' }, unscopedContext());
  assert.equal(result.isError, true);
  const resultBody = body(result);
  assert.equal(resultBody.code, 'project_scope_required');
  assert.match(resultBody.error, /unauthenticated/);
  db.close();
});

test('the self-referential MCP tool filter excludes queue/write-context but includes the three findings tools', () => {
  const tools = [
    { name: 'orbit_status' },
    { name: 'orbit_queue_prompt' },
    { name: 'orbit_write_context' },
    { name: 'orbit_findings_add' },
    { name: 'orbit_findings_search' },
    { name: 'orbit_findings_mark' },
  ];
  const filtered = filterSelfReferentialOrbitMcpTools(tools).map((tool) => tool.name);
  assert.ok(filtered.includes('orbit_status'));
  assert.ok(filtered.includes('orbit_findings_add'));
  assert.ok(filtered.includes('orbit_findings_search'));
  assert.ok(filtered.includes('orbit_findings_mark'));
  assert.ok(!filtered.includes('orbit_queue_prompt'));
  assert.ok(!filtered.includes('orbit_write_context'));

  assert.equal(isSelfReferentialOrbitMcpAllowedTool('orbit_findings_add'), true);
  assert.equal(isSelfReferentialOrbitMcpAllowedTool('orbit_queue_prompt'), false);
  assert.equal(isSelfReferentialOrbitMcpAllowedTool('orbit_write_context'), false);
});
