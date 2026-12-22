import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createFindingsToolCategory } from '../src/mcp-tools/findings.js';

function body(result) {
  return JSON.parse(result.content[0].text);
}

const FAKE_PROJECTS = { orbit: { path: 'C:/projects/orbit' }, cadenze: { path: 'C:/projects/cadenze' } };

function fixture({ readProjectHead } = {}) {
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
    readProjectHead: readProjectHead || (() => 'b'.repeat(40)),
    getProject: (slug) => FAKE_PROJECTS[slug] || null,
  });
  return { db, category };
}

const finding = (overrides = {}) => ({
  assertion: 'A direct author session can record a finding without a run.',
  kind: 'behavior',
  scope: 'project',
  evidence: [{ path: 'src/mcp-tools/findings.js', commit: 'a'.repeat(40) }],
  ...overrides,
});

// A real, local, tokenless MCP connection (Claude desktop, Codex, Cursor) that
// carries the canonical operator authority resolved from a valid credential.
function authorContext(overrides = {}) {
  return {
    sessionProjectSlug: null,
    mcpSessionId: 'session-author',
    options: {
      authorization: { authority: 'operator', credentialKind: 'jwt', accountId: 'acct-author', requestedProject: null, reason: 'jwt account owns this node' },
      selfReferentialOrbitReadOnly: false,
      isSocketLocal: true,
      isTunneled: true,
    },
    ...overrides,
  };
}

function queuedWorkerContext(overrides = {}) {
  return {
    sessionProjectSlug: 'orbit',
    mcpSessionId: 'session-worker',
    options: {
      authorization: { authority: 'project-agent', credentialKind: 'project-token', accountId: null, requestedProject: 'orbit', reason: 'valid project token' },
      selfReferentialOrbitReadOnly: false,
      isSocketLocal: true,
      isTunneled: false,
    },
    ...overrides,
  };
}

function remoteUnauthenticatedContext(overrides = {}) {
  return {
    sessionProjectSlug: null,
    mcpSessionId: 'session-remote',
    options: {
      authorization: { authority: 'unauthenticated', credentialKind: 'none', accountId: null, requestedProject: null, reason: 'no valid credential' },
      selfReferentialOrbitReadOnly: false,
      isSocketLocal: false,
      isTunneled: true,
    },
    ...overrides,
  };
}

test('author session with an explicit project can add a finding with no run_id', async () => {
  const { db, category } = fixture();
  const added = await category.execute('orbit_findings_add', {
    project: 'orbit', findings: [finding()],
  }, authorContext());
  assert.equal(added.isError, undefined);
  const addedBody = body(added);
  assert.equal(addedBody.project, 'orbit');
  const row = db.prepare('SELECT origin_run, origin_runner, observed_commit FROM project_findings').get();
  assert.equal(row.origin_run, null);
  assert.equal(row.origin_runner, 'author-session');
  assert.equal(row.observed_commit, 'b'.repeat(40));
  db.close();
});

test('operator remains an author when the resolver carries the requested project', async () => {
  const { db, category } = fixture();
  const added = await category.execute('orbit_findings_add', {
    project: 'orbit', findings: [finding()],
  }, authorContext({ sessionProjectSlug: 'orbit' }));
  assert.equal(added.isError, undefined);
  assert.equal(db.prepare('SELECT origin_runner FROM project_findings').get().origin_runner, 'author-session');
  db.close();
});

test('author session without an explicit project is refused as unscoped', async () => {
  const { db, category } = fixture();
  const result = await category.execute('orbit_findings_search', { query: 'anything' }, authorContext());
  assert.equal(result.isError, true);
  const resultBody = body(result);
  assert.equal(resultBody.code, 'unscoped');
  db.close();
});

test('author session naming an unconfigured project is refused', async () => {
  const { db, category } = fixture();
  const result = await category.execute('orbit_findings_search', { project: 'not-a-real-project', query: 'anything' }, authorContext());
  assert.equal(result.isError, true);
  assert.equal(body(result).code, 'project_not_found');
  db.close();
});

test('a queued worker supplying a project other than its bound run is refused', async () => {
  const { db, category } = fixture();
  const result = await category.execute('orbit_findings_add', {
    project: 'cadenze', run_id: 11, findings: [finding()],
  }, queuedWorkerContext());
  assert.equal(result.isError, true);
  assert.equal(body(result).code, 'project_scope_mismatch');
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'project_findings'").get().count, 0);
  db.close();
});

test('a remote, unauthenticated session naming a project is still refused', async () => {
  const { db, category } = fixture();
  const result = await category.execute('orbit_findings_add', {
    project: 'orbit', findings: [finding()],
  }, remoteUnauthenticatedContext());
  assert.equal(result.isError, true);
  assert.equal(body(result).code, 'project_scope_required');
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'project_findings'").get().count, 0);
  db.close();
});

test('a worktree-session-bound call resolves its project with no project argument', async () => {
  const { db, category } = fixture();
  const boundContext = authorContext({ workingSessionProjectSlug: 'orbit' });
  const added = await category.execute('orbit_findings_add', { findings: [finding()] }, boundContext);
  assert.equal(added.isError, undefined);
  assert.equal(body(added).project, 'orbit');
  const row = db.prepare('SELECT origin_runner FROM project_findings').get();
  assert.equal(row.origin_runner, 'author-session');
  db.close();
});

test('queued workers keep run_id required and owned by their project', async () => {
  const { db, category } = fixture();
  const missingRunId = await category.execute('orbit_findings_add', { findings: [finding()] }, queuedWorkerContext());
  assert.equal(missingRunId.isError, true);
  assert.equal(body(missingRunId).code, 'invalid_run_id');
  db.close();
});
