import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { git } from './helpers/git.mjs';
import { inspectAttributedReachableCommit } from '../src/mechanical-stall-healer.js';
import { scanCommitAttribution } from '../src/commit-attribution-reverification.js';
import { classifyPipelineStatus } from '../src/pipeline-item-contract.js';
import { resolveCliSessionLifecycle } from '../src/cli-session-lifecycle.js';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { createJsonRouteCache, invalidateRouteCachesForEvent } from '../src/route-response-cache.js';

const require = createRequire(import.meta.url);
await import('../src/modules/renderer-performance-recovery.js');
await import('../src/modules/pipeline-store.js');
const recovery = globalThis.OrbitRendererPerformanceRecovery;
const store = globalThis.OrbitPipelineStore;
const policy = require('../src/modules/pipeline-action-policy.cjs');
const scratch = join(process.cwd(), '.orbit/tmp');
mkdirSync(scratch, { recursive: true });

test('two owned commits form one published lineage; conflicting identity and unrelated branches refuse', async () => {
  const root = mkdtempSync(join(scratch, 'lineage-7946-'));
  const db = new DatabaseSync(':memory:');
  const g = args => git(root, ['-c', 'core.hooksPath=', ...args], { MEMTRACE_PRECOMMIT: 'off' });
  db.exec(`CREATE TABLE prompt_commit_ownership (id INTEGER PRIMARY KEY, project TEXT, queue_row_id INTEGER,
    commit_hash TEXT, is_task_commit INTEGER, evidence_json TEXT);`);
  try {
    g(['init', '-b', 'master']); g(['config', 'user.name', 'Fixture']); g(['config', 'user.email', 'fixture@example.invalid']);
    const commit = (file, text, subject) => {
      writeFileSync(join(root, file), text); g(['add', '--', file]); g(['commit', '-m', subject]);
      return g(['rev-parse', 'HEAD']);
    };
    const base = commit('base.txt', 'base', 'base');
    g(['switch', '-c', 'run/q1']);
    const first = commit('first.txt', 'implementation', '[Orbit] Prompt #7946 — implementation');
    const second = commit('second.txt', 'supplemental', '[Orbit] Prompt #7946 — supplemental');
    const logOnly = commit('COMPLETION_LOG.archive.md', 'projection', 'chore: completion log for Prompt #7946 [orbit-auto]');
    const origin = join(root, 'remote.git'); g(['init', '--bare', origin]); g(['remote', 'add', 'origin', origin]);
    g(['push', 'origin', 'HEAD:master']); g(['fetch', 'origin']);
    const identity = hash => JSON.stringify({ queueRowId: 1, project: 'fixture', branch: 'run/q1', runToken: 'run-1', launchAttemptId: 'attempt-1', baselineCommit: base, commitHash: hash });
    const own = (id, hash, evidence = identity(hash)) => db.prepare('INSERT INTO prompt_commit_ownership VALUES (?, ?, ?, ?, 1, ?)').run(id, 'fixture', 1, hash, evidence);
    own(1, first); own(2, second); own(3, logOnly);
    const row = { id: 1, project: 'fixture', commit_verified_hash: logOnly, launch_attempt_id: 'attempt-1', prompt_number: '7946' };
    const inspect = () => inspectAttributedReachableCommit({ db, row, projectRoot: root, canonicalRef: 'refs/remotes/origin/master' });
    const proof = await inspect();
    assert.equal(proof.ok, true); assert.equal(proof.commit, second);
    assert.deepEqual(new Set(proof.commits), new Set([first, second]));
    const scan = scanCommitAttribution({ projectRoot: root, row });
    assert.deepEqual(new Set(scan.candidates.map(c => c.hash)), new Set([first, second]));
    db.prepare('UPDATE prompt_commit_ownership SET evidence_json = ? WHERE id=2').run(identity(second).replace('run-1', 'unrelated-run'));
    assert.equal((await inspect()).reason, 'ambiguous-attribution');
    db.prepare('UPDATE prompt_commit_ownership SET evidence_json = ? WHERE id=2').run(identity(second));
    g(['switch', '-c', 'unrelated', base]);
    const unrelated = commit('unrelated.txt', 'unrelated', '[Orbit] Prompt #9999 — unrelated');
    own(4, unrelated);
    g(['switch', 'run/q1']); g(['merge', '--no-edit', 'unrelated']); g(['push', 'origin', 'HEAD:master']); g(['fetch', 'origin']);
    assert.equal((await inspect()).reason, 'ambiguous-attribution');
    db.prepare('DELETE FROM prompt_commit_ownership WHERE id=4').run();
    db.prepare('UPDATE prompt_commit_ownership SET queue_row_id=2 WHERE id=2').run();
    row.commit_verified_hash = second;
    assert.equal((await inspect()).reason, 'ambiguous-attribution');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('terminal evidence rows stop running presentation and CLI diagnostics; active finalization remains accurate', () => {
  const ended = { status: 'evidence_incomplete', verdict: 'evidence_incomplete', completed_at: '2026-10-03T16:45:40Z',
    terminal_reason: JSON.stringify({ state: 'EVIDENCE_INCOMPLETE', evidence: { verificationTerminal: true } }) };
  const classification = classifyPipelineStatus({ rawStatus: ended.status, verdict: ended.verdict, row: ended });
  assert.equal(classification.section, 'needs-attention'); assert.equal(classification.terminal, true);
  const presentation = store.derivePresentation({ ...ended, section: classification.section });
  assert.equal(presentation.verifying, false); assert.equal(presentation.elapsedLiveEligible, false);
  assert.doesNotMatch(presentation.cardClass, /rp-running/);
  assert.equal(resolveCliSessionLifecycle({ queueRow: ended }).state, 'completed');
  const active = { ...ended, terminal_reason: { evidence: { verificationInFlight: true } } };
  assert.equal(classifyPipelineStatus({ rawStatus: active.status, row: active }).section, 'verifying');
  assert.equal(resolveCliSessionLifecycle({ queueRow: active }).state, 'finalizing');
  assert.equal(resolveCliSessionLifecycle({ queueRow: { status: 'finalizing' } }).state, 'finalizing');
  assert.equal(resolveCliSessionLifecycle({ queueRow: ended, activeEntry: { pid: 42 }, pidAlive: true }).state, 'live');
  const uiSource = readFileSync('src/modules/pipeline.js', 'utf8');
  const copyStart = uiSource.indexOf('    const terminalHeadline = item.status');
  const copyEnd = uiSource.indexOf('    if (terminalHeadline', copyStart);
  const context = vm.createContext({ item: { status: ended.status, terminalReason: { headline: 'Reconciliation is checking this run' } }, _isVerifying: false });
  vm.runInContext(uiSource.slice(copyStart, copyEnd) + '\nglobalThis.headline = terminalHeadline;', context);
  assert.match(context.headline, /review the report or recheck/); assert.doesNotMatch(context.headline, /Reconciliation is checking/);
  const sentence = policy.partialOutcome({ status: 'evidence_incomplete', terminalReason: {
    evidence: { commit: 'a'.repeat(40), observations: { integration: 'present', publication: 'present' } },
  } }).sentence;
  assert.match(sentence, /landed on the main branch/); assert.doesNotMatch(sentence, /hasn't been added/);
});

test('never-resolving reads cancel and release the authority; latest same-key manual refresh proceeds', async () => {
  let now = 0;
  const authority = recovery.createPipelineRefreshAuthority({ now: () => now, timeoutMs: 30_000 });
  let oldContext;
  const old = authority.run({ key: 'pipeline:/queue/all', reason: 'poll' }, context => {
    oldContext = context; return new Promise(() => {});
  });
  await Promise.resolve();
  now = 462_000;
  const latest = authority.run({ key: 'pipeline:/queue/all', reason: 'user-refresh-hold', force: true }, context => ({ applied: context.isCurrent(), cardStatus: 'completed' }));
  assert.equal(latest.action, 'started'); assert.equal(oldContext.signal.aborted, true);
  assert.equal((await old.promise).stale, true);
  assert.deepEqual(await latest.promise, { applied: true, cardStatus: 'completed' });
  assert.equal(authority.snapshot().active, null);
});

test('authority timeout releases an ignored abort without a manual cleanup', async () => {
  const authority = recovery.createPipelineRefreshAuthority({ timeoutMs: 10 });
  const expired = authority.run({ key: 'pipeline:body' }, () => new Promise(() => {}));
  assert.equal((await expired.promise).stale, true);
  assert.equal(authority.snapshot().active, null);
  const next = authority.run({ key: 'pipeline:body' }, () => 'ready');
  assert.equal(await next.promise, 'ready');
});

test('safeFetch bounds a response body that ignores its abort signal', async () => {
  const source = readFileSync('src/dashboard.html', 'utf8');
  const start = source.indexOf('async function safeFetch(');
  const end = source.indexOf('\nvar _pwSidebarBadgeRenderDepth', start);
  const context = vm.createContext({ AbortController, DOMException, setTimeout, clearTimeout, performance,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: () => new Promise(() => {}) }) });
  vm.runInContext(source.slice(start, end), context);
  const result = await context.safeFetch('/queue/all', 10, { returnResponse: true });
  assert.equal(result.errorType, 'timeout');
});

test('runtime wrapper admits manual refresh while the old authority call is abandoned', async () => {
  const source = readFileSync('src/dashboard.html', 'utf8');
  const start = source.indexOf('  window.rpPipelineRefresh = async function() {', source.indexOf('window.rpRefreshQueuePauseState ='));
  const end = source.indexOf('    if (_rpPipelineStillBootLoading())', start);
  let calls = 0;
  const authority = recovery.createPipelineRefreshAuthority();
  const context = vm.createContext({ window: {}, _rpPipelineRuntimeInFlight: true, _rpPipelineRefreshQueuedOptions: null,
    _rpPipelineRetryTimer: null, _rpPipelineRetryAttempt: 0,
    _rpPipelinePerfFlag: () => true, _rpPipelineRefreshAuthority: authority, console, setTimeout, clearTimeout,
    _orig: options => authority.run({ key: 'pipeline:/queue/all', force: options.force }, () => {
      calls++; return calls === 1 ? new Promise(() => {}) : { stale: true, cardStatus: 'completed' };
    }).promise,
  });
  vm.runInContext(source.slice(start, end) + '  };', context);
  const old = context.window.rpPipelineRefresh({}); await Promise.resolve();
  await context.window.rpPipelineRefresh({ force: true, manualRetry: true });
  await old;
  assert.equal(calls, 2); assert.equal(context._rpPipelineRuntimeInFlight, false);
});

test('successful completion recheck invalidates cached evidence and updates the rendered card model', async () => {
  const source = readFileSync('src/server.js', 'utf8');
  const route = source.slice(source.indexOf("app.post('/api/completion/:project/:number/recheck'"), source.indexOf('const _queueRecoveryActionContext'));
  assert.match(route, /_scheduleProjectionRebuild\(slug/);
  assert.match(route, /broadcastDeployEvent\(\{ type: 'queue-updated', project: slug/);
  const broadcast = source.slice(source.indexOf('function broadcastDeployEvent('), source.indexOf('function broadcastDeployEvent(') + 6000);
  assert.match(broadcast, /invalidateRouteCachesForEvent\(event\)/);
  const cache = createJsonRouteCache('queue-all', { ttlMs: 60_000 });
  let row = { id: 1, project: 'fixture', queueRowId: 1, status: 'evidence_incomplete',
    section: 'needs-attention', verdict: 'evidence_incomplete', updatedAt: '2026-10-03T16:45:40Z' };
  let body;
  const res = { type() { return this; }, send(value) { body = JSON.parse(value); } };
  const load = () => ({ items: [row] });
  await cache.send(res, 'fixture', load);
  let state = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: body.items });
  assert.equal(store.selectPresentationProjection(state)[0].presentation.section, 'needs-attention');
  row = { ...row, status: 'completed', verdict: 'shipped', section: 'history', updatedAt: '2026-10-03T17:23:26Z',
    completedAt: '2026-10-03T16:39:49Z', terminalReason: { state: 'SHIPPED' } };
  await cache.send(res, 'fixture', load);
  assert.equal(body.items[0].status, 'evidence_incomplete', 'the old response really is cached');
  invalidateRouteCachesForEvent({ type: 'queue-updated', project: 'fixture', id: 1 });
  await cache.send(res, 'fixture', load);
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: body.items, authoritativeForSelectedWindow: true });
  const rendered = store.selectPresentationProjection(state)[0].presentation;
  assert.equal(rendered.section, 'history'); assert.equal(rendered.verifying, false);
  assert.match(rendered.badge.label, /Shipped/); assert.equal(rendered.elapsedLiveEligible, false);
});
