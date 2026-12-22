import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { APP_READ_TOOL_NAMES, createAppReadToolCategory } from '../src/mcp-tools/app-read.js';
import { APP_READ_WORKSPACE_TOOL_NAMES, RESPONSE_BUDGET_CHARS, diaryHtmlToText, scrubText } from '../src/mcp-tools/app-read-workspace.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';
import { DEFAULT_COORDINATOR_LIST_STATUSES, listCoordinatorsByStatus, readCoordinatorDetail } from '../src/routes/coordinator.js';
import { peekCachedVersionAvailability, versionAvailabilityDiagnostics } from '../src/version-availability-cache.js';

const root = process.cwd();
// Fixture secrets are assembled at runtime so the commit credential gate does
// not mistake test placeholders for real credentials.
const OPERATOR_KIND = ['local', 'operator', 'token'].join('-');
const OPERATOR = { options: { authorization: { authority: 'operator', credentialKind: OPERATOR_KIND } } };
const PROJECT_AGENT = (project) => ({
  sessionProjectSlug: project,
  effectiveProjectSlug: project,
  options: { authorization: { authority: 'project-agent', credentialKind: ['project', 'token'].join('-'), requestedProject: project } },
});
const FAKE_ANTHROPIC = ['sk', 'ant', 'api03', 'FAKEVALUEFORTEST1234567890'].join('-');
const FAKE_GITHUB = ['ghp', 'FAKEGITHUBVALUE1234567890abcdef'].join('_');
const FAKE_BEARER_VALUE = ['abcdefgh', 'ijklmnop', 'qrstuv'].join('');
const FAKE_BEARER = ['Bearer', FAKE_BEARER_VALUE].join(' ');
const FAKE_LONG = ['AbCdEf012345', 'GhIjKl678901', 'MnOpQr234567', 'StUv'].join('');
const SECRETS = [FAKE_ANTHROPIC, FAKE_GITHUB, FAKE_BEARER_VALUE, FAKE_LONG];
const COMMIT = 'a'.repeat(8) + '0123456789abcdef0123456789abcdef';
const LONG_SESSION_ID = 'external-agent-ws-e8f839102cecc95-59d40d4c4c';

function parse(res) {
  return JSON.parse(res.content[0].text);
}

function assertNoSecrets(res) {
  const text = res.content[0].text;
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `secret leaked: ${secret.slice(0, 6)}`);
}

function assertBounded(res) {
  assert.ok(res.content[0].text.length < 10_000, `response ${res.content[0].text.length} chars is over the backstop`);
}

function session(overrides = {}) {
  return {
    sessionId: 's-1',
    projectId: 'alpha',
    projectName: 'alpha',
    title: 'Fix the thing',
    workspacePath: 'D:/work/alpha',
    agentId: 'claude',
    agentLabel: 'Claude Code',
    pid: 1234,
    startedAt: '2026-11-14T10:00:00.000Z',
    lastActivityAt: '2026-11-14T10:05:00.000Z',
    endedAt: null,
    processState: 'running',
    viewers: 1,
    hasLease: false,
    leaseHolder: null,
    alive: true,
    staleReason: null,
    channelMode: 'structured',
    baseCommit: COMMIT,
    baseBranch: 'master',
    turnState: 'idle',
    lastAgentText: `Done. I used ${FAKE_BEARER} and left the rest alone.`,
    pendingAsks: { count: 1, first: 'Bash' },
    pipelineQueueRowIds: [7, 8],
    ...overrides,
  };
}

test('#8515 the six new tools are built-in, read-only, not writes, and in the app-read category', () => {
  const builtIn = extractBuiltInMcpToolNames(root);
  assert.equal(APP_READ_WORKSPACE_TOOL_NAMES.length, 6);
  for (const name of APP_READ_WORKSPACE_TOOL_NAMES) {
    assert.ok(APP_READ_TOOL_NAMES.includes(name), `${name} is in the app-read category`);
    assert.ok(builtIn.includes(name), `${name} has a tool definition`);
    assert.ok(MCP_READ_TOOL_NAMES.has(name), `${name} is in MCP_READ_TOOL_NAMES`);
    assert.equal(MCP_WRITE_TOOL_NAMES.has(name), false, `${name} is not a write`);
  }
  assert.equal(createAppReadToolCategory().category, 'app-read');
});

test('#8515 server.js wires each source to the function its dashboard route uses', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  for (const wire of [
    /readAgentSessions: \(\) => readLiveAgentSessions\(\)/,
    /readCoordinators: \(statuses\) => listCoordinatorsByStatus\(statuses\)/,
    /readCoordinatorDetail: \(id\) => readCoordinatorDetail\(id, \{ config \}\)/,
    /readRunDiaryStatus: \(slug, run\) => getRunDiaryStatus\(slug, run\)/,
    /readVersion: \(\) => _buildVersionReadModel\(\{ peekAvailability: true \}\)/,
  ]) assert.match(server, wire);
  // The dashboard routes call the same shared readers (pure refactor).
  assert.match(server, /app\.get\('\/version', \(_req, res\) => \{\s*res\.json\(_buildVersionReadModel\(\)\);/);
  const sessions = readFileSync(join(root, 'src', 'routes', 'agent-sessions.js'), 'utf8');
  assert.match(sessions, /app\.get\('\/api\/agent-sessions', requireLocalhost, \(req, res\) => \{\s*res\.json\(\{ sessions: readLiveAgentSessions\(\) \}\);/);
  const coordinator = readFileSync(join(root, 'src', 'routes', 'coordinator.js'), 'utf8');
  assert.match(coordinator, /res\.json\(listCoordinatorsByStatus\(req\.query\.statuses\)\)/);
  assert.match(coordinator, /readCoordinatorDetail\(Number\(req\.params\.id\), \{ config \}\)/);
});

test('#8515 orbit_agent_sessions_list: shape, ordering, filters, limits and redaction', async () => {
  const sessions = [
    session(),
    session({ sessionId: LONG_SESSION_ID, projectId: 'beta', projectName: 'beta', lastActivityAt: '2026-11-14T11:00:00.000Z', title: `t ${FAKE_GITHUB}` }),
    session({ sessionId: 's-3', processState: 'ended', endedAt: '2026-11-14T09:00:00.000Z', lastActivityAt: '2026-11-14T09:00:00.000Z', alive: false }),
  ];
  const category = createAppReadToolCategory({ sources: { readAgentSessions: () => sessions } });
  const res = await category.execute('orbit_agent_sessions_list', {}, OPERATOR);
  assert.equal(res.isError, undefined);
  assertNoSecrets(res);
  const body = parse(res);
  assert.equal(body.ok, true);
  assert.equal(body.total, 3);
  assert.deepEqual(body.sessions.map((s) => s.sessionId), [LONG_SESSION_ID, 's-1', 's-3']);
  const first = body.sessions[1];
  assert.equal(first.agentId, 'claude');
  assert.equal(first.processState, 'running');
  assert.equal(first.pendingAskCount, 1);
  assert.equal('lastAgentText' in first, false, 'the list carries no agent prose');
  assert.equal('pid' in first, false);
  // A long lowercase session id is an identifier, not a key.
  assert.equal(body.sessions[0].sessionId, LONG_SESSION_ID);

  const running = parse(await category.execute('orbit_agent_sessions_list', { state: 'running' }, OPERATOR));
  assert.equal(running.sessions.every((s) => s.processState === 'running'), true);
  assert.equal(running.total, 2);
  const limited = parse(await category.execute('orbit_agent_sessions_list', { limit: 1 }, OPERATOR));
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.total, 3);
  const bad = await category.execute('orbit_agent_sessions_list', { state: 'zombie' }, OPERATOR);
  assert.equal(parse(bad).code, 'invalid_state');

  const scoped = parse(await category.execute('orbit_agent_sessions_list', {}, PROJECT_AGENT('beta')));
  assert.equal(scoped.project, 'beta');
  assert.deepEqual(scoped.sessions.map((s) => s.sessionId), [LONG_SESSION_ID]);
  const mismatch = await category.execute('orbit_agent_sessions_list', { project: 'alpha' }, PROJECT_AGENT('beta'));
  assert.equal(parse(mismatch).code, 'project_scope_mismatch');
});

test('#8515 orbit_agent_sessions_list caps the list at 50 and fits the response budget', async () => {
  const many = Array.from({ length: 120 }, (_, i) => session({ sessionId: `s-${i}`, title: 'x'.repeat(500) }));
  const category = createAppReadToolCategory({ sources: { readAgentSessions: () => many } });
  const res = await category.execute('orbit_agent_sessions_list', { limit: 1000 }, OPERATOR);
  const body = parse(res);
  assert.ok(body.sessions.length <= 50);
  assert.equal(body.total, 120);
  assert.ok(body.sessions.every((s) => s.title.length <= 120));
  assert.ok(res.content[0].text.length <= RESPONSE_BUDGET_CHARS + 200);
  assertBounded(res);
  const byDefault = parse(await category.execute('orbit_agent_sessions_list', {}, OPERATOR));
  assert.ok(byDefault.returned <= 20);
});

test('#8515 orbit_agent_sessions_list when the source is empty or absent', async () => {
  const empty = createAppReadToolCategory({ sources: { readAgentSessions: () => [] } });
  const body = parse(await empty.execute('orbit_agent_sessions_list', {}, OPERATOR));
  assert.equal(body.ok, true);
  assert.deepEqual(body.sessions, []);
  const none = createAppReadToolCategory({ sources: {} });
  for (const [name, args] of [['orbit_agent_sessions_list', {}], ['orbit_agent_session_get', { session_id: 's-1' }]]) {
    const res = await none.execute(name, args, OPERATOR);
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'unavailable');
  }
});

test('#8515 orbit_agent_session_get: detail, inline scrubbing, not found and scope', async () => {
  const category = createAppReadToolCategory({ sources: { readAgentSessions: () => [session(), session({ sessionId: 's-2', projectId: 'beta', projectName: 'beta' })] } });
  const res = await category.execute('orbit_agent_session_get', { session_id: 's-1' }, OPERATOR);
  assertNoSecrets(res);
  assertBounded(res);
  const { session: detail } = parse(res);
  assert.equal(detail.sessionId, 's-1');
  assert.equal(detail.baseCommit, COMMIT, 'a 40-character commit hash is not redacted');
  assert.equal(detail.workspacePath, 'D:/work/alpha');
  assert.deepEqual(detail.pipelineQueueRowIds, [7, 8]);
  assert.match(detail.lastAgentText, /^Done\. I used Bearer \[secret removed\] and left the rest alone\.$/);
  assert.equal(parse(await category.execute('orbit_agent_session_get', {}, OPERATOR)).code, 'session_id_required');
  assert.equal(parse(await category.execute('orbit_agent_session_get', { session_id: 'nope' }, OPERATOR)).code, 'not_found');
  // A project-scoped caller cannot read another project's session.
  assert.equal(parse(await category.execute('orbit_agent_session_get', { session_id: 's-2' }, PROJECT_AGENT('alpha'))).code, 'not_found');
});

function coordinatorRows() {
  return {
    coordinator: {
      id: 41, project: 'alpha', title: 'Split the server', status: 'executing', base_commit: COMMIT,
      integration_branch: 'coord/41', shared_context: `context with ${FAKE_ANTHROPIC} inside`, max_parallel: 4,
      created_at: '2026-11-14 10:00:00', updated_at: '2026-11-14 11:00:00', advisor: null,
      decompose_error: JSON.stringify({ category: 'parse', message: 'bad json' }),
    },
    subtasks: [
      { id: 1, coordinator_id: 41, title: 'Step one', prompt: `Do it with key ${FAKE_GITHUB}`, phase: 1, status: 'completed', commit_hash: COMMIT, files_touched: JSON.stringify(['src/a.js', 'src/b.js']), depends_on: '[]', retry_count: 0 },
      { id: 2, coordinator_id: 41, title: 'Step two', prompt: 'Then this', phase: 2, status: 'running', files_touched: JSON.stringify(['src/a.js']), depends_on: '[1]', error_message: null, retry_count: 1 },
      { id: 3, coordinator_id: 41, title: 'Step three', prompt: 'Last', phase: 2, status: 'pending', files_touched: null, depends_on: '[1]' },
    ],
  };
}

test('#8515 readCoordinatorDetail and listCoordinatorsByStatus keep the routes\' semantics', () => {
  const rows = coordinatorRows();
  const detail = readCoordinatorDetail(41, { config: {}, readCoordinator: (id) => (id === 41 ? rows.coordinator : null), readSubtasks: () => rows.subtasks });
  assert.deepEqual(detail.subtasks[0].files_touched, ['src/a.js', 'src/b.js']);
  assert.deepEqual(detail.subtasks[1].depends_on, [1]);
  assert.deepEqual(detail.subtasks[0].conflicts, [{ subtask_id: 2, subtask_title: 'Step two', files: ['src/a.js'] }]);
  assert.ok(detail.cost_projection);
  assert.ok('parent_state' in detail);
  assert.equal(readCoordinatorDetail(99, { config: {}, readCoordinator: () => null, readSubtasks: () => [] }), null);
  const seen = [];
  listCoordinatorsByStatus(undefined, { readCoordinators: (s) => { seen.push(s); return []; } });
  listCoordinatorsByStatus('executing, merged', { readCoordinators: (s) => { seen.push(s); return []; } });
  listCoordinatorsByStatus(['running'], { readCoordinators: (s) => { seen.push(s); return []; } });
  assert.deepEqual(seen, [[...DEFAULT_COORDINATOR_LIST_STATUSES], ['executing', 'merged'], ['running']]);
});

test('#8515 orbit_coordinator_plans_list and orbit_coordinator_plan_get', async () => {
  const rows = coordinatorRows();
  const statusCalls = [];
  const sources = {
    readCoordinators: (statuses) => { statusCalls.push(statuses); return [rows.coordinator, { ...rows.coordinator, id: 42, project: 'beta', title: 'Other' }]; },
    readCoordinatorDetail: (id) => readCoordinatorDetail(id, { config: {}, readCoordinator: (n) => (n === 41 ? rows.coordinator : null), readSubtasks: () => rows.subtasks }),
  };
  const category = createAppReadToolCategory({ sources });
  const list = await category.execute('orbit_coordinator_plans_list', { status: ['executing'] }, OPERATOR);
  assertNoSecrets(list);
  const listBody = parse(list);
  assert.deepEqual(statusCalls[0], ['executing']);
  assert.equal(listBody.total, 2);
  assert.deepEqual(Object.keys(listBody.plans[0]).sort(), ['baseCommit', 'createdAt', 'id', 'integrationBranch', 'maxParallel', 'project', 'startedAt', 'status', 'title', 'updatedAt']);
  assert.equal('shared_context' in listBody.plans[0], false);
  const scopedList = parse(await category.execute('orbit_coordinator_plans_list', {}, PROJECT_AGENT('beta')));
  assert.deepEqual(scopedList.plans.map((p) => p.id), [42]);

  const get = await category.execute('orbit_coordinator_plan_get', { id: 41 }, OPERATOR);
  assertNoSecrets(get);
  assertBounded(get);
  const { plan } = parse(get);
  assert.equal(plan.status, 'executing');
  assert.equal(plan.subtaskCount, 3);
  assert.deepEqual(plan.subtaskStatusCounts, { completed: 1, running: 1, pending: 1 });
  assert.deepEqual(plan.steps.map((s) => s.status), ['completed', 'running', 'pending']);
  assert.deepEqual(plan.steps[1].dependsOn, [1]);
  assert.deepEqual(plan.steps[0].conflictsWith, [2]);
  assert.equal(plan.steps[0].commitHash, COMMIT);
  assert.equal('promptExcerpt' in plan.steps[0], false, 'prompts are left out by default');
  assert.match(plan.sharedContextExcerpt, /context with \[secret removed\] inside/);
  assert.deepEqual(plan.decomposeError, { category: 'parse', message: 'bad json' });
  const withPrompts = parse(await category.execute('orbit_coordinator_plan_get', { id: 41, include_prompts: true }, OPERATOR));
  assert.equal(withPrompts.plan.steps[0].promptExcerpt, 'Do it with key [secret removed]');

  assert.equal(parse(await category.execute('orbit_coordinator_plan_get', {}, OPERATOR)).code, 'id_required');
  assert.equal(parse(await category.execute('orbit_coordinator_plan_get', { id: 99 }, OPERATOR)).code, 'not_found');
  assert.equal(parse(await category.execute('orbit_coordinator_plan_get', { id: 41 }, PROJECT_AGENT('beta'))).code, 'not_found');
});

test('#8515 coordinator tools bound big plans and report an unavailable queue', async () => {
  const rows = coordinatorRows();
  const big = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, title: 'T'.repeat(400), prompt: 'P'.repeat(5000), phase: 1, status: 'pending', files_touched: JSON.stringify(Array.from({ length: 40 }, (_, f) => `src/file-${f}.js`)), depends_on: '[]' }));
  const category = createAppReadToolCategory({
    sources: {
      readCoordinators: () => Array.from({ length: 300 }, (_, i) => ({ ...rows.coordinator, id: i + 1 })),
      readCoordinatorDetail: (id) => readCoordinatorDetail(id, { config: {}, readCoordinator: () => rows.coordinator, readSubtasks: () => big }),
    },
  });
  const list = await category.execute('orbit_coordinator_plans_list', { limit: 500 }, OPERATOR);
  assertBounded(list);
  assert.ok(parse(list).plans.length <= 50);
  const get = await category.execute('orbit_coordinator_plan_get', { id: 1, include_prompts: true }, OPERATOR);
  assertBounded(get);
  const { plan } = parse(get);
  assert.equal(plan.subtaskCount, 200);
  assert.ok(plan.steps.length <= 50);
  assert.ok(plan.steps.every((s) => s.filesTouched.length <= 10 && s.title.length <= 200 && s.promptExcerpt.length <= 400));

  const broken = createAppReadToolCategory({ sources: { readCoordinators: () => { throw new Error('no queue'); }, readCoordinatorDetail: () => { throw new Error('no queue'); } } });
  assert.equal(parse(await broken.execute('orbit_coordinator_plans_list', {}, OPERATOR)).code, 'queue_unavailable');
  assert.equal(parse(await broken.execute('orbit_coordinator_plan_get', { id: 1 }, OPERATOR)).code, 'queue_unavailable');
  const empty = createAppReadToolCategory({ sources: { readCoordinators: () => [] } });
  assert.deepEqual(parse(await empty.execute('orbit_coordinator_plans_list', {}, OPERATOR)).plans, []);
  const none = createAppReadToolCategory({ sources: {} });
  assert.equal(parse(await none.execute('orbit_coordinator_plans_list', {}, OPERATOR)).code, 'unavailable');
});

function diaryFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8515-diary-'));
  const diaryDir = join(dir, 'context', 'diary');
  mkdirSync(diaryDir, { recursive: true });
  writeFileSync(join(diaryDir, 'run-8514.html'), '<html><head><style>p{}</style><script>var x=1</script></head><body><h1>Run 8514</h1><p>Started &amp; done.</p></body></html>');
  const filler = Array.from({ length: 600 }, (_, i) => `<p>Entry ${i}: checked the build and wrote notes.</p>`).join('');
  writeFileSync(join(diaryDir, 'run-8515.html'), `<html><body><h1>Run 8515</h1><p>Used ${FAKE_BEARER} once.</p><p>Key ${FAKE_LONG} in a log line.</p>${filler}<p>Final entry here.</p></body></html>`);
  const meta = JSON.stringify({ runId: 'run-8515', note: 'no timestamp yet' });
  writeFileSync(join(diaryDir, 'meta.json'), meta);
  writeFileSync(join(diaryDir, 'feedback.md'), ['# Feedback channel — run run-8515', '', '---', '[2026-11-14T10:00:00Z] [operator] [observation]', `Looks fine, token ${FAKE_GITHUB}`, '---', ''].join('\n'));
  const projects = {
    alpha: { path: dir, settings: { 'diary.path': 'context/diary' } },
    nodiary: { path: dir, settings: {} },
  };
  return { dir, diaryDir, meta, projects };
}

test('#8515 orbit_run_diary_read lists runs and reads one run without writing', async () => {
  const fx = diaryFixture();
  try {
    const category = createAppReadToolCategory({ sources: { readProjects: () => fx.projects, readRunDiaryStatus: () => ({}) } });
    const list = await category.execute('orbit_run_diary_read', { project: 'alpha' }, OPERATOR);
    assertBounded(list);
    const listBody = parse(list);
    assert.equal(listBody.available, true);
    assert.equal(listBody.total, 2);
    assert.deepEqual(listBody.runs.map((r) => r.runId).sort(), ['run-8514', 'run-8515']);
    assert.ok(listBody.runs.every((r) => r.file.startsWith('context/diary/') && !('filePath' in r)));
    const one = parse(await category.execute('orbit_run_diary_read', { project: 'alpha', limit: 1 }, OPERATOR));
    assert.equal(one.runs.length, 1);

    const read = await category.execute('orbit_run_diary_read', { project: 'alpha', file: 'context/diary/run-8515.html' }, OPERATOR);
    assertNoSecrets(read);
    assertBounded(read);
    const { run } = parse(read);
    assert.equal(run.runId, 'run-8515');
    assert.equal(run.truncated, 'start_cut');
    assert.ok(run.text.length <= 3000);
    assert.match(run.text, /Final entry here\.$/);
    assert.equal(run.feedbackCount, 1);
    assert.match(run.feedback[0].text, /token \[secret removed\]/);

    const head = parse(await category.execute('orbit_run_diary_read', { project: 'alpha', file: 'context/diary/run-8515.html', from: 'start', max_chars: 99999 }, OPERATOR));
    assert.ok(head.run.text.length <= 6000);
    assert.match(head.run.text, /^Run 8515\nUsed Bearer \[secret removed\] once\.\nKey \[secret removed\] in a log line\./);

    const small = parse(await category.execute('orbit_run_diary_read', { project: 'alpha', file: 'context/diary/run-8514.html' }, OPERATOR));
    assert.equal(small.run.text, 'Run 8514\nStarted & done.');
    assert.equal(small.run.truncated, false);

    // readOnly: the meta.json timestamp backfill the dashboard does is skipped.
    assert.equal(readFileSync(join(fx.diaryDir, 'meta.json'), 'utf8'), fx.meta);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('#8515 orbit_run_diary_read refusals and empty states', async () => {
  const fx = diaryFixture();
  try {
    const category = createAppReadToolCategory({ sources: { readProjects: () => fx.projects } });
    assert.equal(parse(await category.execute('orbit_run_diary_read', {}, OPERATOR)).code, 'project_required');
    assert.equal(parse(await category.execute('orbit_run_diary_read', { project: 'ghost' }, OPERATOR)).code, 'project_not_found');
    const none = parse(await category.execute('orbit_run_diary_read', { project: 'nodiary' }, OPERATOR));
    assert.equal(none.available, false);
    assert.equal(none.configured, false);
    assert.equal(parse(await category.execute('orbit_run_diary_read', { project: 'alpha', file: '../../etc/passwd' }, OPERATOR)).code, 'not_found');
    assert.equal(parse(await category.execute('orbit_run_diary_read', { project: 'alpha', file: 'context/diary/missing.html' }, OPERATOR)).code, 'not_found');
    // A project-scoped session reads its own diary without naming it, and never another.
    assert.equal(parse(await category.execute('orbit_run_diary_read', {}, PROJECT_AGENT('alpha'))).total, 2);
    assert.equal(parse(await category.execute('orbit_run_diary_read', { project: 'nodiary' }, PROJECT_AGENT('alpha'))).code, 'project_scope_mismatch');
    const unavailable = createAppReadToolCategory({ sources: {} });
    assert.equal(parse(await unavailable.execute('orbit_run_diary_read', { project: 'alpha' }, OPERATOR)).code, 'unavailable');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('#8515 peekCachedVersionAvailability never starts the availability worker', () => {
  const before = versionAvailabilityDiagnostics();
  const peek = peekCachedVersionAvailability(join(tmpdir(), 'orbit-8515-no-such-log.md'));
  assert.equal(peek.state, 'undetermined');
  assert.equal(peek.reason, 'not_checked_yet');
  assert.equal(peek.available, null);
  assert.deepEqual(versionAvailabilityDiagnostics(), before);
  assert.equal(versionAvailabilityDiagnostics().running, false);
});

test('#8515 orbit_version_status: shape, trust, dropped details and unavailable', async () => {
  const read = {
    version: '2.8514', running: '2.8514', available: '2.8520',
    gitState: { available: true, hash: COMMIT, ahead: 0, behind: 3 },
    availability: {
      state: 'behind', trustworthy: true, available: '2.8520', reason: null, checkedAt: '2026-11-14T10:00:00.000Z',
      workspaceSyncDegradation: { cwd: 'D:/Orbit', dirtyPaths: ['a', 'b'], token: FAKE_ANTHROPIC },
    },
    environment: 'desktop',
  };
  const category = createAppReadToolCategory({ sources: { readVersion: () => read, readUpdateSettings: () => ({ autoUpdate: false }) } });
  const res = await category.execute('orbit_version_status', {}, PROJECT_AGENT('alpha'));
  assertNoSecrets(res);
  assertBounded(res);
  const body = parse(res);
  assert.equal(body.running, '2.8514');
  assert.equal(body.available, '2.8520');
  assert.equal(body.newerVersionKnown, true);
  assert.equal(body.autoUpdate, false);
  assert.equal(body.gitState.hash, COMMIT);
  assert.equal('workspaceSyncDegradation' in body.availability, false);
  assert.equal(body.availability.state, 'behind');

  const untrusted = createAppReadToolCategory({ sources: { readVersion: () => ({ ...read, availability: { state: 'undetermined', trustworthy: false, reason: 'not_checked_yet' } }) } });
  const u = parse(await untrusted.execute('orbit_version_status', {}, OPERATOR));
  assert.equal(u.newerVersionKnown, false);
  assert.equal(u.autoUpdate, null);
  assert.equal(u.availability.reason, 'not_checked_yet');

  for (const sources of [{}, { readVersion: () => null }]) {
    const none = createAppReadToolCategory({ sources });
    assert.equal(parse(await none.execute('orbit_version_status', {}, OPERATOR)).code, 'unavailable');
  }
});

test('#8515 scrubText and diaryHtmlToText', () => {
  assert.equal(scrubText(`a ${FAKE_ANTHROPIC} b`), 'a [secret removed] b');
  assert.equal(scrubText(`x ${FAKE_GITHUB}.`), 'x [secret removed].');
  assert.equal(scrubText(`h ${FAKE_BEARER}`), 'h Bearer [secret removed]');
  assert.equal(scrubText(`url https://u:${FAKE_BEARER_VALUE}@host/x`), 'url https://[secret removed]@host/x');
  assert.equal(scrubText(`see https://h/x?${['tok', 'en'].join('')}=${FAKE_BEARER_VALUE}&a=1`), 'see https://h/x?[secret removed]&a=1');
  assert.equal(scrubText(`k ${FAKE_LONG}`), 'k [secret removed]');
  // Commit hashes, hyphenated ids and paths are left alone.
  assert.equal(scrubText(`commit ${COMMIT} at ${LONG_SESSION_ID} in D:/.orbit-worktrees/ba05f014-34cc-480a-9e53-80c603a4fcbb/x`), `commit ${COMMIT} at ${LONG_SESSION_ID} in D:/.orbit-worktrees/ba05f014-34cc-480a-9e53-80c603a4fcbb/x`);
  assert.equal(diaryHtmlToText('<p>a&lt;b</p><script>evil()</script><br>c &#39;d&#39; &#x41;'), "a<b\nc 'd' A");
});
