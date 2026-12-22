import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createPluginAPI } from '../src/plugins/plugin-loader.js';
import { buildPluginPromptContent, createPluginQueueService, readPluginQueuedPrompt, validatePluginExternalRef } from '../src/plugins/plugin-queue.js';
import { ensurePluginQueueIndexes, findPluginQueuedPromptRow } from '../src/plugins/plugin-queue-store.js';
import { getById, resolveVerdict, parseDependsOn } from '../src/queue.js';
import { createRetrySuccessorWithDb } from '../src/retry-successor.js';
import { createRetryModelFixtureDb } from './helpers/retry-successor-model-fixture.mjs';
import { validatePromptHeader } from '../src/prompt-contract.js';
import { hasCoordinatorHeader, hasCoordinatorDirective } from '../src/coordinator-ambiguity.js';
import { installQueueHistoryReads, ensureHistoryTable } from '../src/queue-history.js';
import { getDatabase } from '../src/db-driver.js';

const pluginId = 'orbit-triage';
const meta = { queuedByPlugin: pluginId, pluginExternalRef: 'issue:42', requiresHumanReceipt: true };
const owned = (extra = {}) => ({ id: 1, project: 'orbit', prompt_number: '42', status: 'running', metadata: meta, ...extra });
const byRows = rows => id => rows.find(row => row.id === id) || null;

function fixture() {
  const db = createRetryModelFixtureDb();
  db.exec(`ALTER TABLE prompts ADD COLUMN report_summary TEXT;
    ALTER TABLE prompts ADD COLUMN completed_at TEXT;
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;`);
  ensurePluginQueueIndexes(db);
  const read = (id, options) => getById(id, { ...options, db });
  return { db, read };
}

function seedPluginPredecessor(db) {
  const result = db.prepare(`INSERT INTO prompts (project, content, status, metadata, prompt_number)
    VALUES ('orbit', 'Repair issue', 'failed', ?, '42')`).run(JSON.stringify(meta));
  const id = Number(result.lastInsertRowid);
  db.prepare('UPDATE prompts SET root_queue_row_id = ? WHERE id = ?').run(id, id);
  return id;
}

test('v2 is an explicit safe allowlist and enforces plugin ownership', () => {
  const row = owned({ content: 'PRIVATE', log_path: 'PRIVATE', worktree_path: 'PRIVATE', owner_pid: 999,
    report_summary: 'x'.repeat(4001), commit_verified_hash: 'a'.repeat(40), integrated_commit_hash: 'b'.repeat(40),
    push_confirmed_at: 'confirmed', push_ref: 'refs/heads/master', push_remote: 'origin',
    created_at: 'created', started_at: 'started', completed_at: 'completed',
    implementation_completeness: 'complete', verification_status: 'verified' });
  const read = byRows([row, owned({ id: 2, metadata: { queuedByPlugin: 'foreign' } }), owned({ id: 3, metadata: null }), owned({ id: 4, metadata: '{bad' })]);
  const result = readPluginQueuedPrompt(read, pluginId, 1);
  assert.deepEqual(Object.keys(result).sort(), ['readbackVersion', 'id', 'project', 'promptNumber', 'status', 'phase', 'verdict',
    'deliveryStatus', 'implementationCompleteness', 'verificationStatus', 'commitHash', 'integratedCommitHash',
    'pushConfirmedAt', 'pushRef', 'pushRemote', 'createdAt', 'startedAt', 'completedAt', 'reportSummary',
    'reportSummaryTruncated', 'externalRef', 'retryOfQueueId', 'replacedByQueueId', 'rootQueueRowId', 'headQueueId'].sort());
  assert.equal(result.reportSummary.length, 4000);
  assert.equal(result.reportSummaryTruncated, true);
  assert.equal(result.commitHash, row.commit_verified_hash);
  assert.equal(result.integratedCommitHash, row.integrated_commit_hash);
  assert.equal(result.pushConfirmedAt, 'confirmed');
  assert.equal(result.pushRef, 'refs/heads/master');
  assert.equal(result.pushRemote, 'origin');
  assert.deepEqual([result.createdAt, result.startedAt, result.completedAt], ['created', 'started', 'completed']);
  assert.equal(result.externalRef, 'issue:42');
  assert.equal(result.implementationCompleteness, 'complete');
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  for (const id of [2, 3, 4, 0, -1, 'bad', 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(readPluginQueuedPrompt(read, pluginId, id), null);
  const exact = readPluginQueuedPrompt(byRows([owned({ report_summary: 'x'.repeat(4000) })]), pluginId, 1);
  assert.equal(exact.reportSummaryTruncated, false);
  assert.throws(() => readPluginQueuedPrompt(byRows([owned({ status: 'unknown' })]), pluginId, 1), /no plugin phase/);
  assert.throws(() => readPluginQueuedPrompt(byRows([owned({ status: 'toString' })]), pluginId, 1), /no plugin phase/);
});

test('verdict and orthogonal verification reuse the completion authority for all eight verdicts', () => {
  for (const verdict of ['shipped', 'integrated_not_published', 'partial', 'failed', 'evidence_incomplete', 'evidence_conflict', 'cancelled', 'superseded']) {
    const row = owned({ verdict, status: 'running', verification_status: 'verified' });
    const result = readPluginQueuedPrompt(byRows([row]), pluginId, 1);
    assert.equal(result.verdict, resolveVerdict(row));
    assert.equal(result.verdict, verdict, 'raw status cannot determine the verdict');
  }
  const shipped = owned({ verdict: 'shipped', integrated_commit_hash: 'a'.repeat(40), push_confirmed_at: 'confirmed',
    implementation_completeness: 'complete', verification_status: 'verified',
    terminal_reason: JSON.stringify({ evidence: { observations: { acceptance: 'failed' } } }) });
  const failed = readPluginQueuedPrompt(byRows([shipped]), pluginId, 1);
  assert.equal(failed.verdict, 'shipped');
  assert.equal(failed.deliveryStatus, 'shipped');
  assert.equal(failed.verificationStatus, 'failed');
  for (const verification of ['verified', 'pending', 'blocked', 'failed', 'not_applicable']) {
    const row = owned({ verification_status: verification });
    assert.equal(readPluginQueuedPrompt(byRows([row]), pluginId, 1).verificationStatus, verification);
  }
});

test('real retry creation preserves plugin metadata and links superseded originals to their head', () => {
  const { db, read } = fixture();
  try {
    const id = seedPluginPredecessor(db);
    const retry = createRetrySuccessorWithDb(db, id);
    assert.equal(retry.ok, true);
    const successor = read(retry.newId, { decorateDispatch: false });
    for (const key of ['queuedByPlugin', 'pluginExternalRef', 'requiresHumanReceipt']) assert.equal(successor.metadata[key], meta[key]);
    const original = readPluginQueuedPrompt(read, pluginId, id);
    assert.equal(original.status, 'superseded');
    assert.equal(original.replacedByQueueId, retry.newId);
    assert.equal(original.headQueueId, retry.newId);
    const head = readPluginQueuedPrompt(read, pluginId, retry.newId);
    assert.equal(head.retryOfQueueId, id);
    assert.equal(head.rootQueueRowId, id);
    db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(id);
    db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
    assert.equal(readPluginQueuedPrompt(read, pluginId, id).headQueueId, retry.newId, 'archived point reads preserve lineage');
  } finally { db.close(); }
});

test('lineage stops before foreign rows, missing links, cycles and after twenty hops', () => {
  const rows = Array.from({ length: 25 }, (_, i) => owned({ id: i + 1, replaced_by_queue_id: i + 2 }));
  const read = byRows(rows);
  assert.equal(readPluginQueuedPrompt(read, pluginId, 1).headQueueId, 21);
  rows[3].metadata = { queuedByPlugin: 'foreign' };
  assert.equal(readPluginQueuedPrompt(read, pluginId, 1).headQueueId, 3);
  rows[2].replaced_by_queue_id = 1;
  assert.equal(readPluginQueuedPrompt(read, pluginId, 1).headQueueId, 3);
  rows[2].replaced_by_queue_id = 999;
  assert.equal(readPluginQueuedPrompt(read, pluginId, 1).headQueueId, 3);
});

test('externalRef dedupe returns even a cancelled head, includes archive and keeps project/plugin boundaries', async () => {
  const { db, read } = fixture();
  let queued = 0;
  const find = (plugin, ref, project) => findPluginQueuedPromptRow(db, { orbit: {}, other: {} }, plugin, ref, project);
  const service = createPluginQueueService({ getById: read, findByExternalRef: find,
    enqueue: async () => { queued++; return { id: 99 }; } });
  const request = { pluginId, project: 'orbit', title: 'Fix', body: 'Fix it', externalRef: 'issue:42' };
  try {
    assert.equal(service.findPluginQueuedPromptByExternalRef(pluginId, 'missing'), null);
    const id = seedPluginPredecessor(db);
    const retry = createRetrySuccessorWithDb(db, id);
    db.prepare("UPDATE prompts SET status = 'cancelled', verdict = 'cancelled' WHERE id = ?").run(retry.newId);
    db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(id);
    db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
    const result = await service.queuePluginPrompt(request);
    assert.equal(result.id, retry.newId);
    assert.equal(result.deduplicated, true);
    assert.equal(result.status, 'cancelled');
    assert.equal(queued, 0);
    assert.equal(service.findPluginQueuedPromptByExternalRef(pluginId, 'issue:42').id, retry.newId);
    assert.equal(service.findPluginQueuedPromptByExternalRef('foreign', 'issue:42'), null);
    await service.queuePluginPrompt({ ...request, project: 'other' });
    assert.equal(queued, 0, 'the same plugin ref is idempotent across registered projects');
    await service.queuePluginPrompt({ ...request, pluginId: 'foreign' });
    assert.equal(queued, 1);
    for (const invalid of ['', 'a'.repeat(129), 'with space', 'slash/ref', 'x\n', null, 42, {}]) {
      await assert.rejects(service.queuePluginPrompt({ ...request, externalRef: invalid }), /externalRef/);
    }
    validatePluginExternalRef('a'.repeat(128));
    assert.equal(queued, 1);
    // EXPLAIN the exact queries the lookup prepared: project/plugin/ref use the
    // compound expression index rather than a metadata scan in either table.
    const plans = [];
    const prepare = db.prepare.bind(db);
    db.prepare = sql => { plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all('orbit', pluginId, 'issue:42')); return prepare(sql); };
    find(pluginId, 'issue:42', 'orbit');
    db.prepare = prepare;
    assert.equal(plans.length, 2);
    for (const plan of plans) assert.match(plan.detail, /SEARCH .* USING INDEX idx_prompts(?:_archive)?_plugin_external_ref/);
  } finally { db.close(); }
});

test('concurrent calls with one ref enqueue once and failed requests can be retried', async () => {
  let calls = 0;
  let row = null;
  const service = createPluginQueueService({ getById: () => row, findByExternalRef: () => row,
    enqueue: async () => { calls++; row = owned({ id: calls, status: 'pending_approval' }); return { queued: true, id: calls }; } });
  const request = { pluginId, project: 'orbit', externalRef: 'issue:42' };
  const results = await Promise.all([service.queuePluginPrompt(request), service.queuePluginPrompt(request)]);
  assert.equal(calls, 1);
  assert.equal(results[1].deduplicated, true);
  assert.equal(results[1].readbackVersion, 2);
  assert.equal(results[1].headQueueId, results[0].id);
  const failed = createPluginQueueService({ getById: () => null, findByExternalRef: () => null, enqueue: async () => { throw new Error('refused'); } });
  await assert.rejects(failed.queuePluginPrompt(request), /refused/);
  await assert.rejects(failed.queuePluginPrompt(request), /refused/);
});

test('origin stays on line six, cannot change routing and cannot cause a routing refusal', () => {
  for (const origin of ['depends_on: #5', 'Depends on Prompt #5', 'model: x', 'coordinator:']) {
    const content = buildPluginPromptContent({ projectName: 'Orbit', pluginName: 'Triage', title: 'Fix issue', body: 'Task body', origin });
    assert.equal(content.split('\n')[5], `Requested through the Triage plugin: ${origin}`);
    assert.equal(content.split('\n')[12], 'Task body');
    assert.equal(validatePromptHeader(content).valid, true);
    assert.deepEqual(parseDependsOn(content), []);
    assert.equal(hasCoordinatorHeader(content), false);
    assert.equal(hasCoordinatorDirective(content), false);
    assert.equal(content.split('\n').slice(0, 10).some(line => /^model:/i.test(line)), false);
  }
  for (const origin of ['x\ny', 'x\ry', 'x\u2028y', 'x'.repeat(121), null]) {
    assert.throws(() => buildPluginPromptContent({ origin }), /origin/);
  }
});

test('plugin API forwards v2 inputs as itself, exposes publishMode and scopes private secrets', async () => {
  const calls = [];
  const host = { config: { projects: { orbit: { path: 'project', display_name: 'Orbit', gitPublish: { mode: 'push-upstream' } }, local: {} } },
    queuePluginPrompt: request => { calls.push(request); return { id: 1 }; },
    findPluginQueuedPromptByExternalRef: (id, ref) => ({ id, ref }) };
  const writes = [], reads = [];
  const deps = { readSecret: (service, scope) => { reads.push([service, scope]); return scope === pluginId ? 'fixture' : null; },
    writeSecret: (...args) => { writes.push(args); } };
  const api = createPluginAPI(pluginId, host, { name: 'Triage', secretScope: 'private' }, deps);
  await api.setSecret('TOKEN', 'fixture');
  assert.equal(writes[0][3], pluginId);
  assert.equal(api.getSecret('TOKEN'), 'fixture');
  assert.deepEqual(reads, [[`${pluginId}.TOKEN`, pluginId]]);
  const legacy = createPluginAPI('orbit-reach', host, {}, deps);
  await legacy.setSecret('TOKEN', 'fixture');
  assert.equal(writes[1][3], 'orbit');
  legacy.getSecret('TOKEN');
  assert.deepEqual(reads.slice(1), [['orbit-reach.TOKEN', 'orbit-reach'], ['orbit-reach.TOKEN', 'orbit'], ['orbit-reach.TOKEN', undefined]]);
  const configured = createPluginAPI('orbit-reach', { pluginSecretScopes: { 'orbit-reach': 'custom' } }, {}, deps);
  await configured.setSecret('TOKEN', 'fixture');
  assert.equal(writes[2][3], 'custom');
  assert.deepEqual(api.getProjects(), [{ slug: 'orbit', name: 'Orbit', path: 'project', publishMode: 'push-upstream' },
    { slug: 'local', name: null, path: null, publishMode: 'commit-only' }]);
  await api.queuePrompt({ project: 'orbit', title: 'Fix', body: 'Fix', externalRef: 'issue:42', origin: 'model: x', pluginId: 'foreign' });
  assert.equal(calls[0].pluginId, pluginId);
  assert.equal(calls[0].externalRef, 'issue:42');
  assert.equal(calls[0].origin, 'model: x');
  assert.deepEqual(api.findQueuedPromptByExternalRef('issue:42'), { id: pluginId, ref: 'issue:42' });
  assert.equal(api.findQueuedPromptByExternalRef('bad ref'), null);
  assert.match((await api.queuePrompt({ project: 'orbit', title: 'Fix', body: 'Fix', externalRef: 'bad ref' })).error, /externalRef/);
  assert.match((await api.queuePrompt({ project: 'orbit', title: 'Fix', body: 'Fix', origin: 'x\ny' })).error, /origin/);
  assert.equal(calls.length, 1);
  for (const name of ['approve', 'approvePrompt', 'cancel', 'cancelPrompt', 'editPrompt', 'launch', 'spawn', 'dispatch']) assert.equal(api[name], undefined);
});

test('retained archive lookup uses the copied index and the real archive point reader', () => {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'plugin-history-8281-'));
  const db = getDatabase(join(dir, 'queue.db'), { queueHistory: false });
  const history = getDatabase(join(dir, 'queue-history.db'), { queueHistory: false });
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, metadata TEXT, status TEXT); CREATE TABLE prompts_archive (id INTEGER PRIMARY KEY, project TEXT, metadata TEXT, status TEXT)');
    db.exec("INSERT INTO prompts VALUES (8, 'orbit', '{bad-json', 'failed')");
    ensurePluginQueueIndexes(db);
    ensureHistoryTable(db, history, 'prompts_archive');
    history.prepare("INSERT INTO prompts_archive VALUES (7, 'orbit', ?, 'cancelled')").run(JSON.stringify(meta));
    installQueueHistoryReads(db);
    const prepare = db.prepare.bind(db);
    const plans = [];
    db.prepare = sql => { plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all('orbit', pluginId, 'issue:42')); return prepare(sql); };
    const match = findPluginQueuedPromptRow(db, { orbit: {} }, pluginId, 'issue:42');
    db.prepare = prepare;
    assert.equal(match.id, 7);
    assert.match(plans.map(plan => plan.detail).join('\n'), /SEARCH h USING INDEX idx_prompts_archive_plugin_external_ref/);
    assert.equal(plans.some(plan => /SCAN h\b/.test(plan.detail)), false, 'retained metadata lookup uses the copied expression index');
    assert.equal(history.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'idx_prompts_archive_plugin_external_ref'").get().n, 1);
    const read = (id, options) => getById(id, { ...options, db });
    assert.equal(readPluginQueuedPrompt(read, pluginId, 7).id, 7);
  } finally {
    history.close(); db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2 capability is logged once per host initialization, and host wiring preserves receipt metadata', () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(source, /queuedByPlugin: pluginQueue.pluginId, requiresHumanReceipt: true/);
  assert.match(source, /pluginExternalRef: pluginQueue.externalRef/);
  assert.match(source, /findPluginQueuedPromptRow\(getQueueDb\(\), config.projects/);
  assert.match(server, /findPluginQueuedPromptByExternalRef: _mcpServer\?\.findPluginQueuedPromptByExternalRef/);
  const loader = readFileSync(new URL('../src/plugins/plugin-loader.js', import.meta.url), 'utf8');
  assert.equal(loader.split("log('queue read-back v2 available')").length - 1, 1);
  assert.ok(loader.indexOf("log('queue read-back v2 available')") > loader.indexOf('export function initPluginLoader'));
});
