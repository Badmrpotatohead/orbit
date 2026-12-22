import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createFindingsToolCategory, findingsToolRejectionReason } from '../src/mcp-tools/findings.js';
import { findingsAddToolContract } from '../src/project-findings.js';

function body(result) {
  return JSON.parse(result.content[0].text);
}

function fixture({ readRunHead = () => 'a'.repeat(40), getProject = slug => (slug === 'orbit' ? { slug } : null), scan } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      claimed_by TEXT,
      cwd_override TEXT,
      metadata TEXT,
      run_commit_hash TEXT
    );
    INSERT INTO prompts (id, project, claimed_by, cwd_override, metadata)
    VALUES (11, 'orbit', '12345:queue', 'C:/worktrees/orbit-run', '{"agentPromptComposition":{"runner":"codex"}}');
    INSERT INTO prompts (id, project, claimed_by, cwd_override)
    VALUES (12, 'other', 'codex', 'C:/worktrees/other-run');
  `);
  const category = createFindingsToolCategory({
    getDb: () => db,
    readRunHead,
    getProject,
    scan,
  });
  const context = {
    sessionProjectSlug: 'orbit',
    mcpSessionId: 'session-orbit',
    options: {
      authenticatedTokenId: 'token-orbit',
      authorization: { authority: 'project-agent', credentialKind: 'project-token', accountId: null, requestedProject: 'orbit', reason: 'valid project token' },
    },
  };
  return { db, category, context };
}

const finding = (overrides = {}) => ({
  assertion: 'Findings are project scoped.',
  kind: 'constraint',
  scope: 'project',
  evidence: [{ path: 'src/mcp-tools/findings.js', commit: 'a'.repeat(40) }],
  ...overrides,
});

test('findings reject a caller-supplied project that differs from the authenticated session before reads or writes', async () => {
  const { db, category, context } = fixture();
  for (const [name, args] of [
    ['orbit_findings_add', { project: 'other', run_id: 11, findings: [finding()] }],
    ['orbit_findings_search', { project: 'other', query: 'findings' }],
    ['orbit_findings_mark', { project: 'other', id: 'anything', action: 'cited', run_id: 11 }],
  ]) {
    const result = await category.execute(name, args, context);
    assert.equal(result.isError, true, name);
    assert.equal(body(result).code, 'project_scope_mismatch', name);
  }
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'project_findings'").get().count, 0);
  db.close();
});

test('findings add is idempotent across runs and records the authenticated session scope', async () => {
  const { db, category, context } = fixture();
  const first = await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  const second = await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  const firstBody = body(first);
  const secondBody = body(second);

  assert.equal(first.isError, undefined);
  assert.equal(firstBody.findings[0].matched, false);
  assert.equal(secondBody.findings[0].matched, true);
  assert.equal(secondBody.findings[0].id, firstBody.findings[0].id);
  assert.equal(db.prepare('SELECT count(*) AS count FROM project_findings').get().count, 1);
  assert.equal(db.prepare('SELECT project FROM project_findings').get().project, 'orbit');
  assert.equal(db.prepare('SELECT origin_runner FROM project_findings').get().origin_runner, 'codex');
  assert.equal(db.prepare('SELECT observed_commit_source FROM project_findings').get().observed_commit_source, 'worktree');
  db.close();
});

test('findings add records evidence when the run has no worktree HEAD', async () => {
  const { db, category, context } = fixture({ readRunHead: () => null });
  const result = await category.execute('orbit_findings_add', {
    run_id: 11,
    findings: [finding({
      assertion: 'Evidence commits remain available without a run worktree.',
      evidence: [{ path: 'src/mcp-tools/findings.js', commit: 'b'.repeat(40) }],
    })],
  }, context);
  const id = body(result).findings[0].id;
  const row = db.prepare('SELECT observed_commit, observed_commit_source FROM project_findings WHERE id = ?').get(id);
  assert.equal(row.observed_commit, 'b'.repeat(40));
  assert.equal(row.observed_commit_source, 'evidence');
  db.close();
});

test('same assertion from two runs returns the existing finding', async () => {
  const { db, category, context } = fixture();
  db.prepare("INSERT INTO prompts (id, project, claimed_by, cwd_override) VALUES (13, 'orbit', 'claude', 'C:/worktrees/orbit-run-2')").run();
  const first = await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  const second = await category.execute('orbit_findings_add', { run_id: 13, findings: [finding()] }, context);
  assert.equal(body(first).findings[0].id, body(second).findings[0].id);
  assert.equal(body(second).findings[0].matched, true);
  db.close();
});

test('findings tool usage rows capture attribution and safe rejection reasons without query over-retention', async () => {
  const scanned = [];
  const { db, category, context } = fixture({
    getProject: slug => slug === 'orbit' ? { slug, id: 'project-orbit', path: 'C:/orbit' } : null,
    scan: text => { scanned.push(text); return { found: false, matches: [] }; },
  });
  const query = 'x'.repeat(260);
  const search = await category.execute('orbit_findings_search', { query, run_id: 11 }, context);
  assert.equal(search.isError, undefined);
  const searchRow = db.prepare("SELECT project, project_id, run_id, runner, outcome, result_count, query_preview FROM project_findings_tool_calls WHERE tool = 'orbit_findings_search'").get();
  assert.deepEqual(searchRow, {
    project: 'orbit', project_id: 'project-orbit', run_id: 11, runner: 'codex', outcome: 'ok', result_count: 0, query_preview: query.slice(0, 200),
  });
  assert.ok(scanned.includes(query.slice(0, 200)));
  assert.ok(!scanned.includes(query));

  const node = {
    nodeId: 'node-test',
    add: async () => ({ findings: [{ duplicate_of: 'existing-finding' }] }),
    mark: async ({ id, action }) => ({ id, action }),
  };
  const routed = createFindingsToolCategory({
    getDb: () => db,
    getProject: slug => slug === 'orbit' ? { slug, id: 'project-orbit', path: 'C:/orbit' } : null,
    getFindingsNode: () => node,
    getAllProjects: () => ({ orbit: { path: 'C:/orbit' }, other: { path: 'C:/other' } }),
    readRunHead: () => 'a'.repeat(40),
  });
  await routed.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  const duplicate = db.prepare("SELECT outcome, finding_ids FROM project_findings_tool_calls WHERE tool = 'orbit_findings_add'").get();
  assert.equal(duplicate.outcome, 'duplicate_of');
  assert.deepEqual(JSON.parse(duplicate.finding_ids), ['existing-finding']);

  const wrongProject = await routed.execute('orbit_findings_add', {
    run_id: 11,
    findings: [finding({ assertion: 'Wrong project evidence is refused.', evidence: [{ path: 'C:/other/src/file.js', commit: 'a'.repeat(40) }] })],
  }, context);
  assert.equal(body(wrongProject).code, 'wrong_project');
  const wrongProjectCall = db.prepare("SELECT outcome, rejection_reason FROM project_findings_tool_calls WHERE tool = 'orbit_findings_add' ORDER BY id DESC LIMIT 1").get();
  assert.equal(wrongProjectCall.outcome, 'wrong_project');
  assert.equal(wrongProjectCall.rejection_reason, 'evidence must belong to the authenticated project.');
  assert.ok(!wrongProjectCall.rejection_reason.includes('C:/other'));
  await routed.execute('orbit_findings_mark', { id: 'existing-finding', action: 'cited', run_id: 11 }, context);
  const mark = db.prepare("SELECT run_id, runner, outcome, finding_ids FROM project_findings_tool_calls WHERE tool = 'orbit_findings_mark'").get();
  assert.equal(mark.run_id, 11);
  assert.equal(mark.runner, 'codex');
  assert.equal(mark.outcome, 'ok');
  assert.deepEqual(JSON.parse(mark.finding_ids), ['existing-finding']);

  await category.execute('orbit_findings_search', { query: '', run_id: 11 }, context);
  const invalidSearch = db.prepare("SELECT outcome, rejection_reason, run_id, runner FROM project_findings_tool_calls WHERE tool = 'orbit_findings_search' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual(invalidSearch, { outcome: 'invalid', rejection_reason: 'query is required and must be non-empty text.', run_id: 11, runner: 'codex' });
  db.close();
});

test('usage recording failures never fail a findings tool response', async () => {
  const { db, context } = fixture();
  const category = createFindingsToolCategory({
    getDb: () => new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') return sql => {
          if (String(sql).includes('INSERT INTO project_findings_tool_calls')) throw new Error('usage table unavailable');
          return target.prepare(sql);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    getProject: slug => slug === 'orbit' ? { slug } : null,
  });
  const response = await category.execute('orbit_findings_search', { query: 'ordinary search', run_id: 11 }, context);
  assert.equal(response.isError, undefined);
  assert.deepEqual(body(response).findings, []);
  db.close();
});

test('findings reject oversized assertions with the named field and limit', async () => {
  const { db, category, context } = fixture();
  const result = await category.execute('orbit_findings_add', {
    run_id: 11, findings: [finding({ assertion: 'x'.repeat(301) })],
  }, context);
  assert.equal(result.isError, true);
  assert.match(body(result).error, /assertion/);
  assert.match(body(result).error, /300/);
  const usage = db.prepare("SELECT outcome, rejection_reason FROM project_findings_tool_calls WHERE tool = 'orbit_findings_add'").get();
  assert.equal(usage.outcome, 'invalid');
  assert.match(usage.rejection_reason, /assertion/);
  assert.match(usage.rejection_reason, /300/);
  assert.ok(!usage.rejection_reason.includes('x'.repeat(20)));
  db.close();
});

test('findings add contract derives every accepted input rule and evidence example from validator constants', () => {
  const contract = findingsAddToolContract();
  assert.match(contract.description, /300 characters/);
  assert.match(contract.description, /2048 bytes/);
  assert.match(contract.description, /1024 bytes/);
  assert.match(contract.description, /behavior, procedure, constraint, failed_approach, issue/);
  assert.match(contract.description, /project, branch:<name>, task:<prompt-number>, env:<label>/);
  assert.match(contract.description, /prompt_number-only evidence is rejected/);
  assert.match(contract.description, /secret-shaped values/);
  assert.match(contract.description, /distinct is optional and must be a boolean/);
  assert.equal(contract.inputSchema.properties.findings.maxItems, 3);
  const evidence = contract.inputSchema.properties.findings.items.properties.evidence;
  assert.deepEqual(evidence.items.examples, [
    { path: 'src/project-findings.js', commit: '0123456789abcdef' },
    { command: 'node --check src/project-findings.js', outcome: 'Syntax check passed.', commit: '0123456789abcdef' },
    { prompt_number: '8184' },
  ]);
});

test('findings reject prompt-number-only evidence and name the missing durable evidence', async () => {
  const { db, category, context } = fixture();
  const result = await category.execute('orbit_findings_add', {
    run_id: 11,
    findings: [finding({
      assertion: 'Prompt-only evidence is not enough.',
      evidence: [{ prompt_number: '7481' }],
    })],
  }, context);
  assert.equal(result.isError, true);
  assert.match(body(result).error, /path|command/);
  assert.match(body(result).error, /prompt_number-only/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM sqlite_master WHERE type = \'table\' AND name = \'project_findings\'').get().count, 0);
  db.close();
});

test('empty searches return a capture hint while searches with results do not', async () => {
  const { db, category, context } = fixture();
  const empty = body(await category.execute('orbit_findings_search', { query: 'unrecorded topic', run_id: 11 }, context));
  assert.equal(empty.findings.length, 0);
  assert.match(empty.hint, /Nothing is recorded on this topic yet/);
  assert.match(empty.hint, /path or command evidence/);
  assert.ok(empty.hint.length < 300);

  await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context);
  const matched = body(await category.execute('orbit_findings_search', { query: 'project scoped', run_id: 11 }, context));
  assert.equal(matched.findings.length, 1);
  assert.equal(Object.hasOwn(matched, 'hint'), false);
  db.close();
});

test('schema-layer findings rejections use validator field shapes and retain the specific reason', async () => {
  const invalidArgs = { findings: [{ assertion: '', kind: 'constraint', scope: 'project', evidence: [] }] };
  const reason = findingsToolRejectionReason({
    error: 'Findings tool input is invalid; check the named fields and their accepted shapes.',
    code: 'invalid_schema_input',
  }, 'invalid', invalidArgs);
  assert.match(reason, /^assertion is required/);

  const { db, category, context } = fixture();
  await category.execute('orbit_findings_add', { run_id: 11, ...invalidArgs }, context);
  await new Promise(resolve => setImmediate(resolve));
  const row = db.prepare("SELECT outcome, rejection_reason FROM project_findings_tool_calls WHERE tool = 'orbit_findings_add'").get();
  assert.equal(row.outcome, 'invalid');
  assert.match(row.rejection_reason, /^assertion is required/);
  db.close();
});

test('self citations are recorded with a flag but excluded from finding counts', async () => {
  const { db, category, context } = fixture();
  const added = body(await category.execute('orbit_findings_add', { run_id: 11, findings: [finding({ assertion: 'Self citation is attribution only.' })] }, context));
  const id = added.findings[0].id;
  const marked = await category.execute('orbit_findings_mark', { id, action: 'cited', run_id: 11 }, context);
  assert.equal(marked.isError, undefined);
  const counts = db.prepare('SELECT cite_count, last_cited_run FROM project_findings WHERE id = ?').get(id);
  assert.equal(counts.cite_count, 0);
  assert.equal(counts.last_cited_run, null);
  assert.equal(db.prepare('SELECT self FROM project_findings_events WHERE finding_id = ? AND action = \'cited\'').get(id).self, 1);
  db.close();
});

test('findings reject secret-shaped evidence before storage', async () => {
  const { db, category, context } = fixture();
  const secret = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('');
  const result = await category.execute('orbit_findings_add', {
    run_id: 11,
    findings: [finding({ evidence: [{ command: 'curl', outcome: secret, commit: 'a'.repeat(40) }] })],
  }, context);
  assert.equal(result.isError, true);
  assert.equal(body(result).code, 'secret_detected');
  const usage = db.prepare("SELECT outcome, rejection_reason FROM project_findings_tool_calls WHERE tool = 'orbit_findings_add'").get();
  assert.equal(usage.outcome, 'invalid');
  assert.match(usage.rejection_reason, /^evidence /);
  assert.ok(!usage.rejection_reason.includes(secret));
  db.close();
});

test('findings reject cross-project ids on mark', async () => {
  const { db, category, context } = fixture();
  db.exec(`
    CREATE TABLE project_findings (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, assertion TEXT NOT NULL, detail TEXT,
      kind TEXT NOT NULL, scope TEXT NOT NULL, evidence TEXT NOT NULL, status TEXT NOT NULL,
      status_reason TEXT, origin_run INTEGER, origin_runner TEXT, observed_commit TEXT,
      fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      brief_count INTEGER NOT NULL DEFAULT 0, cite_count INTEGER NOT NULL DEFAULT 0,
      last_cited_run INTEGER, checked_commit TEXT
    );
    INSERT INTO project_findings (id, project, assertion, kind, scope, evidence, status, fingerprint, created_at, updated_at)
    VALUES ('other-finding', 'other', 'other', 'issue', 'project', '[]', 'lead', 'fingerprint', 'now', 'now');
  `);
  const result = await category.execute('orbit_findings_mark', {
    id: 'other-finding', action: 'retired', reason: 'not ours', run_id: 11,
  }, context);
  assert.equal(result.isError, true);
  assert.equal(body(result).code, 'project_scope_mismatch');
  db.close();
});

test('retire requires a reason and preserves both retired status and reason', async () => {
  const { db, category, context } = fixture();
  const added = body(await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context));
  const id = added.findings[0].id;
  const missingReason = await category.execute('orbit_findings_mark', { id, action: 'retired', run_id: 11 }, context);
  assert.equal(missingReason.isError, true);
  assert.match(body(missingReason).error, /reason/);
  const retired = await category.execute('orbit_findings_mark', { id, action: 'retired', reason: 'Superseded by a durable guard.', run_id: 11 }, context);
  assert.equal(retired.isError, undefined);
  const row = db.prepare('SELECT status, status_reason FROM project_findings WHERE id = ?').get(id);
  assert.equal(row.status, 'retired');
  assert.equal(row.status_reason, 'Superseded by a durable guard.');
  db.close();
});

test('search excludes stale and retired by default and includes them when requested', async () => {
  const { db, category, context } = fixture();
  const added = body(await category.execute('orbit_findings_add', { run_id: 11, findings: [finding()] }, context));
  const id = added.findings[0].id;
  await category.execute('orbit_findings_mark', { id, action: 'stale', reason: 'Needs recheck.', run_id: 11 }, context);
  const defaultSearch = body(await category.execute('orbit_findings_search', { query: 'findings scoped', run_id: 11 }, context));
  const staleSearch = body(await category.execute('orbit_findings_search', { query: 'findings scoped', status: 'stale', run_id: 11 }, context));
  assert.equal(defaultSearch.findings.length, 0);
  assert.equal(staleSearch.findings.length, 1);
  assert.equal(staleSearch.findings[0].status, 'stale');
  db.close();
});

test('search excludes archived findings by default and includes them when requested', async () => {
  const { db, category, context } = fixture();
  const added = body(await category.execute('orbit_findings_add', { run_id: 11, findings: [finding({ assertion: 'Archived findings remain searchable.' })] }, context));
  const id = added.findings[0].id;
  db.prepare("UPDATE project_findings SET archived_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  const defaultSearch = body(await category.execute('orbit_findings_search', { query: 'archived findings searchable', run_id: 11 }, context));
  const archivedSearch = body(await category.execute('orbit_findings_search', { query: 'archived findings searchable', include_archived: true, run_id: 11 }, context));
  assert.equal(defaultSearch.findings.length, 0);
  assert.deepEqual(archivedSearch.findings.map(row => row.id), [id]);
  db.close();
});
