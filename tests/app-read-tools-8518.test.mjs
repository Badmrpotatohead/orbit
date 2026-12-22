import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { APP_READ_TOOL_NAMES, createAppReadToolCategory } from '../src/mcp-tools/app-read.js';
import { APP_READ_HISTORY_TOOL_NAMES } from '../src/mcp-tools/app-read-history.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';
import { getConvergenceResultByIdReadOnly, listConvergenceResultsReadOnly } from '../src/sweep-convergence.js';
import { ensureConvergenceSchema } from '../src/convergence-gate.js';
import { readNewestPromptCleanLog } from '../src/prompt-log.js';
import { buildQueuePauseStatus } from '../src/server.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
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
const COMMIT = 'b'.repeat(8) + '0123456789abcdef0123456789abcdef';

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

test('#8518 the five new tools are built-in, read-only, not writes, and in the app-read category', () => {
  const builtIn = extractBuiltInMcpToolNames(root);
  assert.equal(APP_READ_HISTORY_TOOL_NAMES.length, 5);
  for (const name of APP_READ_HISTORY_TOOL_NAMES) {
    assert.ok(APP_READ_TOOL_NAMES.includes(name), `${name} is in the app-read category`);
    assert.ok(builtIn.includes(name), `${name} has a tool definition`);
    assert.ok(MCP_READ_TOOL_NAMES.has(name), `${name} is in MCP_READ_TOOL_NAMES`);
    assert.equal(MCP_WRITE_TOOL_NAMES.has(name), false, `${name} is not a write`);
  }
  assert.equal(new Set(APP_READ_TOOL_NAMES).size, APP_READ_TOOL_NAMES.length, 'no duplicate names');
});

test('#8518 server.js wires each source to the function its dashboard route uses', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  for (const wire of [
    /readSweepRuns: \(opts\) => listConvergenceResultsReadOnly\(opts\)/,
    /readSweepRun: \(id\) => getConvergenceResultByIdReadOnly\(id\)/,
    /readTimeline: \(opts\) => readTimelineFeed\(\{ \.\.\.opts, readOnly: true \}\)/,
    /readCompletionRunLog: \(number, slug, opts\) => readNewestPromptCleanLog\(number, slug, opts\)/,
    /readQueuePause: \(project\) => readQueuePauseStatus\(project\)/,
  ]) assert.match(server, wire);
  // The dashboard routes call the same shared readers (pure refactor).
  assert.match(server, /app\.get\('\/api\/queue\/pause', requireLocalhost, \(req, res\) => \{\s*const project = [^\n]+\n\s*res\.json\(readQueuePauseStatus\(project\)\);/);
  assert.match(server, /app\.get\('\/timeline', requireLocalhostOrToken, async \(req, res\) => \{[\s\S]{0,200}res\.json\(await readTimelineFeed\(\{ projectFilter, limit \}\)\);/);
  assert.match(server, /if \(!readOnly\) _timelineCache = \{ data: deduped, ts: now \};/);
  assert.match(server, /const read = await readNewestPromptCleanLog\(promptNumber, project\);/);
});

function sweepRow(db, { project, target, coordinatorId = null, status = 'converged', reason = null, iterations = 1, ref = null, pending = 1, details = null }) {
  db.prepare(`INSERT INTO convergence_results (project, target, coordinator_id, status, reason, iterations, final_verdict_reference, pending_human_merge, details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(project, target, coordinatorId, status, reason, iterations, ref, pending, details == null ? null : JSON.stringify(details));
}

test('#8518 Sweep readers never create the table and read rows newest first', () => {
  const db = new Database(':memory:');
  try {
    assert.deepEqual(listConvergenceResultsReadOnly({}, db), { total: 0, rows: [] });
    assert.equal(getConvergenceResultByIdReadOnly(1, db), null);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE name = 'convergence_results'").all();
    assert.equal(tables.length, 0, 'the read did not run the schema DDL');

    ensureConvergenceSchema(db);
    sweepRow(db, { project: 'alpha', target: 'home', status: 'converged', iterations: 2, details: { actionableFingerprints: ['f1'] } });
    sweepRow(db, { project: 'beta', target: 'cart', status: 'failed', reason: 'reviewer error', pending: 0 });
    const all = listConvergenceResultsReadOnly({}, db);
    assert.equal(all.total, 2);
    assert.deepEqual(all.rows.map((r) => r.project), ['beta', 'alpha']);
    assert.equal(listConvergenceResultsReadOnly({ project: 'alpha' }, db).total, 1);
    assert.equal(listConvergenceResultsReadOnly({ status: 'failed' }, db).rows[0].project, 'beta');
    assert.equal(listConvergenceResultsReadOnly({ limit: 1 }, db).rows.length, 1);
    const one = getConvergenceResultByIdReadOnly(all.rows[1].id, db);
    assert.deepEqual(one.details, { actionableFingerprints: ['f1'] });
    assert.equal(one.pendingHumanMerge, true);
    assert.match(one.alertId, /^sweep-convergence-alert-[0-9a-f]{24}$/);
  } finally {
    db.close();
  }
});

test('#8518 orbit_sweep_runs_list and orbit_sweep_run_get: shape, scope, redaction and bounds', async () => {
  const db = new Database(':memory:');
  try {
    ensureConvergenceSchema(db);
    sweepRow(db, { project: 'alpha', target: 'home', reason: `used ${FAKE_BEARER}`, details: { error: `key ${FAKE_ANTHROPIC} rejected`, big: 'x'.repeat(9000) } });
    sweepRow(db, { project: 'beta', target: 'cart', ref: `https://example.test/v?token=${FAKE_LONG}` });
    for (let i = 0; i < 60; i += 1) sweepRow(db, { project: 'gamma', target: `t-${i}`, reason: 'r'.repeat(300) });
    const sources = {
      readSweepRuns: (opts) => listConvergenceResultsReadOnly(opts, db),
      readSweepRun: (id) => getConvergenceResultByIdReadOnly(id, db),
    };
    const category = createAppReadToolCategory({ sources });

    const list = await category.execute('orbit_sweep_runs_list', { limit: 999 }, OPERATOR);
    assertNoSecrets(list);
    assertBounded(list);
    const body = parse(list);
    assert.equal(body.ok, true);
    assert.equal(body.total, 62);
    assert.ok(body.runs.length <= 50);
    assert.ok(body.truncatedForSize, 'trimmed to the response budget');

    const alpha = parse(await category.execute('orbit_sweep_runs_list', {}, PROJECT_AGENT('alpha')));
    assert.equal(alpha.project, 'alpha');
    assert.deepEqual(alpha.runs.map((r) => r.target), ['home']);
    assert.match(alpha.runs[0].reason, /Bearer \[secret removed\]/);
    const mismatch = await category.execute('orbit_sweep_runs_list', { project: 'beta' }, PROJECT_AGENT('alpha'));
    assert.equal(mismatch.isError, true);
    assert.equal(parse(mismatch).code, 'project_scope_mismatch');

    const id = alpha.runs[0].id;
    const get = await category.execute('orbit_sweep_run_get', { id }, OPERATOR);
    assertNoSecrets(get);
    assertBounded(get);
    const run = parse(get).run;
    assert.equal(run.target, 'home');
    assert.equal(typeof run.details, 'string', 'oversized details are clipped to text');
    assert.ok(run.details.length <= 3000);
    assert.match(run.alertId, /^sweep-convergence-alert-/);

    const betaRow = listConvergenceResultsReadOnly({ project: 'beta' }, db).rows[0];
    const hidden = await category.execute('orbit_sweep_run_get', { id: betaRow.id }, PROJECT_AGENT('alpha'));
    assert.equal(parse(hidden).code, 'not_found');
    const betaGet = await category.execute('orbit_sweep_run_get', { id: betaRow.id }, OPERATOR);
    assertNoSecrets(betaGet);
    assert.equal(parse(await category.execute('orbit_sweep_run_get', {}, OPERATOR)).code, 'id_required');
    assert.equal(parse(await category.execute('orbit_sweep_run_get', { id: 99999 }, OPERATOR)).code, 'not_found');
    assert.equal(parse(await createAppReadToolCategory().execute('orbit_sweep_runs_list', {}, OPERATOR)).code, 'unavailable');
  } finally {
    db.close();
  }
});

function timelineFeed() {
  const events = [
    { id: 'prompt-alpha-8518', type: 'prompt', ts: '2026-11-15T10:00:00Z', project: 'alpha', projectName: 'Alpha', promptNumber: '8518', description: `Ship ${FAKE_GITHUB}`, status: 'completed', model: 'opus', commit: COMMIT, notes: `notes ${FAKE_BEARER} ${'n'.repeat(400)}` },
    { id: 'deploy-1', type: 'deploy', ts: '2026-11-15T09:00:00Z', project: 'beta', projectName: 'Beta', source: 'vercel', url: `https://x.test/?token=${FAKE_LONG}`, status: 'ready', commitMessage: 'fix' },
    { id: 'coord-3', type: 'coordinator', ts: '2026-11-15T08:00:00Z', project: 'alpha', projectName: 'Alpha', title: 'Plan', subtaskCount: 4, integrationBranch: 'orbit/coord-3' },
    { id: 'qa-9', type: 'qa', ts: '2026-11-15T07:00:00Z', project: 'alpha', projectName: 'Alpha', promptNumber: '8517', passCount: 3, failCount: 1, flakyCount: 0 },
  ];
  for (let i = 0; i < 200; i += 1) events.push({ id: `prompt-gamma-${i}`, type: 'prompt', ts: '2026-11-01T00:00:00Z', project: 'gamma', projectName: 'Gamma', promptNumber: String(i), description: 'd'.repeat(300), status: 'completed', notes: 'z'.repeat(300) });
  return events;
}

test('#8518 orbit_timeline_list: read-only feed call, filters, scope, redaction and bounds', async () => {
  const calls = [];
  const all = timelineFeed();
  const readTimeline = (opts) => {
    calls.push(opts);
    const events = opts.projectFilter ? all.filter((e) => e.project === opts.projectFilter) : all;
    return { events: events.slice(0, opts.limit), total: all.length, cached: false };
  };
  const category = createAppReadToolCategory({ sources: { readTimeline } });

  const res = await category.execute('orbit_timeline_list', { limit: 1000 }, OPERATOR);
  assertNoSecrets(res);
  assertBounded(res);
  const body = parse(res);
  assert.equal(body.ok, true);
  assert.ok(body.events.length <= 100);
  assert.equal(body.events[0].commit, COMMIT, 'a commit hash survives redaction');
  assert.match(body.events[0].notesExcerpt, /Bearer \[secret removed\]/);
  assert.ok(body.events[0].notesExcerpt.length <= 240);
  assert.equal(calls[0].projectFilter, null);

  const alpha = parse(await category.execute('orbit_timeline_list', {}, PROJECT_AGENT('alpha')));
  assert.equal(calls.at(-1).projectFilter, 'alpha');
  assert.deepEqual(alpha.events.map((e) => e.type), ['prompt', 'coordinator', 'qa']);
  assert.equal(alpha.events[2].failCount, 1);

  const deploys = parse(await category.execute('orbit_timeline_list', { type: 'deploy' }, OPERATOR));
  assert.equal(deploys.matched, 1);
  assert.equal(deploys.events[0].source, 'vercel');
  assert.equal(parse(await category.execute('orbit_timeline_list', { type: 'nope' }, OPERATOR)).code, 'invalid_type');
  assert.equal(parse(await createAppReadToolCategory().execute('orbit_timeline_list', {}, OPERATOR)).code, 'unavailable');
});

test('#8518 readNewestPromptCleanLog keeps the route read and adds a bounded tail read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8518-log-'));
  try {
    const prompts = join(dir, 'prompts');
    mkdirSync(prompts, { recursive: true });
    writeFileSync(join(prompts, '8518-alpha--q42.log'), 'raw');
    const body = `start\n${'line\n'.repeat(3000)}used ${FAKE_BEARER} here\nlast line é`;
    writeFileSync(join(prompts, '8518-alpha--q42.clean.log'), body);

    const full = await readNewestPromptCleanLog('8518', 'alpha', { logsRoot: dir });
    assert.equal(full.found, true);
    assert.equal(full.content, body);
    assert.equal(Object.hasOwn(full, 'truncated'), false, 'the route read is unchanged');

    const tail = await readNewestPromptCleanLog('8518', 'alpha', { logsRoot: dir, tailBytes: 64 });
    assert.equal(tail.found, true);
    assert.equal(tail.truncated, true);
    assert.equal(tail.sizeBytes, Buffer.byteLength(body));
    assert.match(tail.content, /last line é$/);
    assert.ok(Buffer.byteLength(tail.content) <= 64);

    const missing = await readNewestPromptCleanLog('9999', 'alpha', { logsRoot: dir });
    assert.deepEqual(missing, { found: false, path: null, content: '' });
    writeFileSync(join(prompts, '8000-alpha--q1.log'), 'raw only');
    const noClean = await readNewestPromptCleanLog('8000', 'alpha', { logsRoot: dir });
    assert.equal(noClean.found, false);
    assert.match(noClean.path, /8000-alpha--q1\.clean\.log$/);
    assert.ok(noClean.error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#8518 orbit_completion_run_log: tail, scrubbing, project ownership and refusals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8518-run-'));
  try {
    const prompts = join(dir, 'prompts');
    mkdirSync(prompts, { recursive: true });
    writeFileSync(join(prompts, '8518-alpha--q42.log'), 'raw');
    writeFileSync(join(prompts, '8518-alpha--q42.clean.log'), `${'"quoted"\n'.repeat(2000)}key ${FAKE_ANTHROPIC}\ntoken ${FAKE_GITHUB}\nDone.`);
    writeFileSync(join(prompts, '7000-beta--q7.log'), 'raw');
    writeFileSync(join(prompts, '7000-beta--q7.clean.log'), 'beta only');
    const before = readFileSync(join(prompts, '8518-alpha--q42.clean.log'), 'utf8');
    const projects = { alpha: { path: 'D:/alpha' }, beta: { path: 'D:/beta' } };
    const category = createAppReadToolCategory({ sources: {
      readProjects: () => projects,
      readCompletionRunLog: (number, slug, opts) => readNewestPromptCleanLog(number, slug, { ...opts, logsRoot: dir }),
    } });

    const res = await category.execute('orbit_completion_run_log', { project: 'alpha', number: '#8518' }, OPERATOR);
    assertNoSecrets(res);
    assertBounded(res);
    const { run } = parse(res);
    assert.equal(run.file, '8518-alpha--q42.clean.log');
    assert.equal(run.truncated, 'start_cut');
    assert.ok(run.text.length <= 4000);
    assert.match(run.text, /\[secret removed\]\nDone\.$/);

    const small = parse(await category.execute('orbit_completion_run_log', { project: 'alpha', number: '8518', max_chars: 10 }, OPERATOR));
    assert.equal(small.run.text, 'ved]\nDone.');

    // A byte cut through a credential: the partial first line is dropped.
    const fragment = FAKE_ANTHROPIC.slice(9);
    const cutSource = createAppReadToolCategory({ sources: {
      readProjects: () => projects,
      readCompletionRunLog: () => ({ found: true, path: join(prompts, '8518-alpha--q42.clean.log'), content: `${fragment} tail\nok`, truncated: true, sizeBytes: 9999 }),
    } });
    const cutRes = await cutSource.execute('orbit_completion_run_log', { project: 'alpha', number: '8518' }, OPERATOR);
    assert.equal(cutRes.content[0].text.includes(fragment), false);
    assert.equal(parse(cutRes).run.text, 'ok');

    // The resolver's fallback to another project's log is not followed.
    const cross = await category.execute('orbit_completion_run_log', { project: 'alpha', number: '7000' }, OPERATOR);
    assert.equal(parse(cross).code, 'not_found');
    const own = parse(await category.execute('orbit_completion_run_log', { number: '7000' }, PROJECT_AGENT('beta')));
    assert.equal(own.run.text, 'beta only');
    assert.equal(own.run.truncated, false);
    assert.equal(parse(await category.execute('orbit_completion_run_log', { project: 'alpha', number: '7000' }, PROJECT_AGENT('beta'))).code, 'project_scope_mismatch');

    assert.equal(parse(await category.execute('orbit_completion_run_log', { number: '1' }, OPERATOR)).code, 'project_required');
    assert.equal(parse(await category.execute('orbit_completion_run_log', { project: 'alpha' }, OPERATOR)).code, 'number_required');
    assert.equal(parse(await category.execute('orbit_completion_run_log', { project: 'alpha', number: '../x' }, OPERATOR)).code, 'invalid_number');
    assert.equal(parse(await category.execute('orbit_completion_run_log', { project: 'zeta', number: '1' }, OPERATOR)).code, 'project_not_found');
    assert.equal(readFileSync(join(prompts, '8518-alpha--q42.clean.log'), 'utf8'), before, 'the log is not touched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#8518 orbit_queue_pause_status: global, per project, reasons, scope and redaction', async () => {
  const userReason = { type: 'user-pause', reason: 'manual', headline: 'Queue paused by user', message: `Paused with ${FAKE_BEARER}`, attribution: { actor: 'operator', surface: 'dashboard' } };
  const systemReason = { type: 'system-pause', reason: 'worktree provisioning failed', detail: `token ${FAKE_GITHUB}` };
  const projectRows = {
    alpha: { project: 'alpha', userPaused: true, userReason, systemPaused: false, systemReason: null, paused: true, reason: userReason, updatedAt: '2026-11-15T10:00:00Z', updatedBy: 'pause-api' },
    beta: { project: 'beta', userPaused: false, userReason: null, systemPaused: true, systemReason, paused: true, reason: systemReason, updatedAt: '2026-11-15T09:00:00Z', updatedBy: 'system' },
  };
  const reads = [];
  // Mirrors readQueuePauseStatus in server.js, over fixtures, through the real builder.
  const readQueuePause = (project) => {
    reads.push(project);
    if (project) return buildQueuePauseStatus({ project, pauseState: projectRows[project] || { paused: false }, running: 1, held: 2 });
    const states = Object.values(projectRows);
    return buildQueuePauseStatus({
      pauseState: { paused: true, updatedAt: '2026-11-15T11:00:00Z', updatedBy: 'pause-api' },
      running: 3,
      held: 4,
      projectPauses: states.map((s) => ({ ...s, attribution: s.reason?.attribution ? { ...s.reason.attribution, timestamp: s.updatedAt } : null })),
      blockedProjects: states.filter((s) => s.systemPaused).map((s) => ({ project: s.project, reason: s.systemReason, running: 0, held: 5, recovery: 'Resolve it.' })),
      manualPauseRestoredAtStartup: true,
    });
  };
  const category = createAppReadToolCategory({ sources: { readQueuePause } });

  const global = await category.execute('orbit_queue_pause_status', {}, OPERATOR);
  assertNoSecrets(global);
  assertBounded(global);
  const g = parse(global);
  assert.equal(g.scope, 'global');
  assert.equal(g.paused, true);
  assert.equal(g.restoredFromLastSession, true);
  assert.equal(g.running, 3);
  assert.equal(g.projectPauseCount, 2);
  assert.deepEqual(g.projectPauses.map((p) => [p.project, p.userPaused, p.systemPaused]), [['alpha', true, false], ['beta', false, true]]);
  assert.equal(g.projectPauses[0].attribution.surface, 'dashboard');
  assert.match(g.projectPauses[0].reason.message, /Bearer \[secret removed\]/);
  assert.equal(g.blockedProjects[0].project, 'beta');
  assert.equal(g.blockedProjects[0].held, 5);

  const scoped = await category.execute('orbit_queue_pause_status', {}, PROJECT_AGENT('beta'));
  assertNoSecrets(scoped);
  const s = parse(scoped);
  assert.equal(s.scope, 'project');
  assert.equal(s.project, 'beta');
  assert.equal(s.systemPaused, true);
  assert.match(s.systemPauseRecovery, /system pause/);
  assert.equal(s.reason.reason, 'worktree provisioning failed');
  assert.deepEqual(s.globalManualPause, { paused: true, updatedAt: '2026-11-15T11:00:00Z' });
  assert.equal(s.dispatchStopped, true);
  assert.equal('projectPauses' in s, false, 'a project view does not list other projects');
  assert.equal(scoped.content[0].text.includes('alpha'), false);
  assert.deepEqual(reads.slice(-2), ['beta', '']);

  const quiet = parse(await category.execute('orbit_queue_pause_status', { project: 'gamma' }, OPERATOR));
  assert.equal(quiet.paused, false);
  assert.equal(quiet.held, 2);
  assert.equal(parse(await category.execute('orbit_queue_pause_status', { project: 'alpha' }, PROJECT_AGENT('beta'))).code, 'project_scope_mismatch');
  assert.equal(parse(await createAppReadToolCategory().execute('orbit_queue_pause_status', {}, OPERATOR)).code, 'unavailable');
  const broken = createAppReadToolCategory({ sources: { readQueuePause: () => { throw new Error('db closed'); } } });
  assert.equal(parse(await broken.execute('orbit_queue_pause_status', {}, OPERATOR)).code, 'queue_unavailable');
});
