import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-protection-8192-'));
process.env.ORBIT_CONFIG_DIR = fixtureRoot;
writeFileSync(join(fixtureRoot, 'config.json'), JSON.stringify({ projectsRoot: fixtureRoot, projects: { fixture: { path: fixtureRoot } } }));
const guardModule = await import('../src/destructive-command-guard.js');
const { destructiveGuardDiagnostics, preflightDestructiveGuard, evaluateDestructiveCommand } = guardModule;
const { authorityDiagnostics, autonomousAuthorityFailure } = await import('../src/harness-permissions.js');
const baselineRevision = 'cf8a5342c';
async function baselineModule(path) {
  const source = execFileSync('git', ['show', `${baselineRevision}:${path}`], { encoding: 'utf8', windowsHide: true });
  const rewritten = source.replace(/from '(\.\/[^']+)'/g, (_, relative) => `from '${new URL(relative, new URL(`../${path}`, import.meta.url)).href}'`);
  return import(`data:text/javascript;base64,${Buffer.from(rewritten).toString('base64')}`);
}
const baselineGuard = await baselineModule('src/destructive-command-guard.js');
const baselineHarness = await baselineModule('src/harness-permissions.js');
const healthy = () => ({ status: 0, stdout: 'dcg 0.6.5' });
const missing = () => ({ error: Object.assign(new Error('missing'), { code: 'ENOENT' }) });
const unhealthy = () => ({ status: 2, stdout: '' });
function record(overrides = {}) {
  return { health: 'active', status: 'active', coverage: 'orbit-command', runner: 'codex', sessionId: 'session-a', queueRowId: 7, ...overrides };
}
function describe(guard, harness = null, overrides = {}) {
  return destructiveGuardDiagnostics({ guard, harness, sessionId: 'session-a', queueRowId: 7,
    session: { runner: 'codex', exitCode: null, _destructiveCommandGuard: guard }, ...overrides });
}

test('same baseline fixtures retain every preflight enforcement and launch-policy output', () => {
  for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
    for (const [kind, spawnSyncImpl] of [['healthy', healthy], ['missing', missing], ['unhealthy', unhealthy]]) {
      for (const interceptionMode of ['orbit-command', 'agent-child-shells-uncovered']) {
        const args = { complexity, interceptionMode, runner: 'codex', sessionId: 'session-a', queueRowId: 7,
          healthOptions: { binary: `fixture-${kind}-${complexity}-${interceptionMode}`, spawnSyncImpl, retries: 0 } };
        const before = baselineGuard.preflightDestructiveGuard(args);
        const after = preflightDestructiveGuard(args);
        for (const field of ['allowed', 'status', 'health', 'coverage', 'warning', 'reason', 'version', 'degraded']) {
          // Probe elapsed duration is a measurement, not an enforcement output.
          const stable = value => typeof value === 'string' ? value.replace(/elapsedMs=\d+/g, 'elapsedMs=<measured>') : value;
          assert.deepEqual(stable(after[field]), stable(before[field]), field);
        }
        if (kind !== 'healthy') assert.match(describe(after).guardMessage, /unavailable or unhealthy/);
      }
    }
  }
  for (const promptContent of ['npm install', 'git status']) {
    const args = { dependencyModeEffective: 'link', promptContent, healthOptions: { spawnSyncImpl: healthy } };
    assert.equal(preflightDestructiveGuard(args).allowed, baselineGuard.preflightDestructiveGuard(args).allowed);
  }
  for (const runner of ['codewhale', 'codex', 'grok']) {
    const args = { requested: { runner, requestedPosture: 'full-access' }, effective: { runtimePosture: 'auto', allowShell: true, sandboxMode: 'workspace-write' }, detection: { cliDetected: true } };
    const before = baselineHarness.authorityDiagnostics(args);
    const after = authorityDiagnostics(args);
    for (const field of Object.keys(before)) assert.deepEqual(after[field], before[field]);
    assert.equal(autonomousAuthorityFailure(after), baselineHarness.autonomousAuthorityFailure(before));
  }
});

test('binary health, absent hooks, declared wiring and earlier good probes stay distinct', () => {
  const uncovered = describe(record({ status: 'uncovered', coverage: 'agent-child-shells-uncovered' }));
  assert.match(uncovered.guardMessage, /healthy.*descendants uncovered.*Hook state.*not been verified/);
  const configured = describe(record());
  assert.match(configured.guardMessage, /declared by the caller; no guarded invocation/);
  assert.equal(configured.guardEvidence.hookState, 'unverified');
  assert.equal(configured.guardEvidence.invocationEvidence, 'unverified');
  assert.equal(configured.guardEvidence.nodeId, null);
  assert.match(describe(record({ degraded: true })).guardMessage, /earlier verified-good probe/);
});

test('one policy result has command-only scope and leaves all decision fields identical', () => {
  for (const [decision, status] of [['allow', 0], ['deny', 1], ['allow', 2]]) {
    const args = { command: 'inert command fixture', runner: 'codex', sessionId: 'session-a', queueRowId: 7,
      spawnSyncImpl: () => ({ status, stdout: JSON.stringify({ decision }) }) };
    const before = baselineGuard.evaluateDestructiveCommand(args);
    const after = evaluateDestructiveCommand(args);
    const { evidenceDescription, ...enforcement } = after;
    assert.deepEqual(enforcement, before);
    if (status < 2) assert.match(evidenceDescription, /one supplied command.*descendant interception.*sandbox containment/);
  }
  // A result is returned to its caller, never silently promoted to a session receipt.
  assert.equal(describe(record()).guardEvidence.invocationEvidence, 'unverified');
});

test('historical, replacement, wrong runner/node/session and missing remote records never establish current protection', () => {
  const guard = record();
  for (const overrides of [
    { session: null }, { sessionId: 'replacement' }, { queueRowId: 8 },
    { session: { exitCode: 0, runner: 'codex', _destructiveCommandGuard: guard } },
    { session: { exitCode: null, runner: 'claude', _destructiveCommandGuard: guard } },
    { session: { exitCode: null, runner: 'codex', _destructiveCommandGuard: { ...guard } } },
  ]) {
    const result = describe(guard, { sandboxMode: 'workspace-write' }, overrides);
    assert.equal(result.guardEvidence.currentSession, false);
    assert.match(result.guardMessage, /historical or belongs to another session/);
    assert.match(result.sandboxMessage, /historical or unattributed/);
  }
  assert.equal(describe(record({ nodeId: 'backup-pc' })).guardEvidence.currentSession, false);
  assert.match(destructiveGuardDiagnostics().guardMessage, /unavailable/);
});

test('sandbox support/configuration is separate from invocation evidence', () => {
  assert.match(describe(record(), { sandboxSupport: 'unsupported', sandboxPlatform: 'win32' }).sandboxMessage, /unsupported.*win32/);
  assert.match(describe(record(), { sandboxMode: 'workspace-write', sandboxSupport: 'supported' }).sandboxMessage, /Configuration:|configuration:/);
  assert.match(describe(record(), { sandboxMode: 'workspace-write' }).sandboxMessage, /not been observed/);
  assert.match(describe(record({ coverage: 'agent-child-shells-uncovered' }), { sandboxMode: 'workspace-write' }).guardMessage, /may still have sandbox constraints/);
  // Existing grant evidence is owned independently and must not imply dcg coverage.
  const matrix = { filesystem: 'workspace', network: 'denied' };
  return import('../src/agent-sessions/capability-grant.js').then(({ effectiveProjectAccessAuthority }) => {
    const existing = effectiveProjectAccessAuthority({ sandboxMatrix: matrix });
    assert.deepEqual(existing.effective.sandbox, matrix);
    assert.equal(describe(record()).guardEvidence.invocationEvidence, 'unverified');
  });
});

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const uiStart = dashboard.indexOf('    const guardStatus = String(item.guardStatus');
const uiEnd = dashboard.indexOf('    const _reviewFailureStored', uiStart);
const render = new Function('item', 'esc', `${dashboard.slice(uiStart, uiEnd)}return destructiveGuardHtml;`);
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
test('actual dashboard renderer shows qualified wiring, history, missing evidence, and escaped sandbox explanations', () => {
  const item = { status: 'running', guardStatus: 'active', ...describe(record(), { sandboxMode: '<fixture>' }) };
  const html = render(item, esc);
  assert.match(html, /Guard wiring declared/);
  assert.match(html, /no guarded invocation/);
  assert.match(html, /&lt;fixture>/);
  assert.doesNotMatch(html, /Guard active|verified_user/);
  assert.match(render({ ...item, ...describe(record(), null, { session: null }) }, esc), /Protection evidence historical/);
  assert.match(render({ status: 'running', ...destructiveGuardDiagnostics() }, esc), /Guard evidence unavailable/);
  const dead = record({ health: 'dead', status: 'dead' });
  assert.match(render({ status: 'running', guardStatus: 'dead', ...describe(dead) }, esc), /UNGUARDED — guard dead.*unavailable or unhealthy/);
  assert.match(render({ status: 'running', guardStatus: 'uncovered', ...describe(record({ coverage: 'agent-child-shells-uncovered' })) }, esc), /Guard path uncovered.*descendants uncovered/);
});

test('actual Settings renderer describes installation/hooks without claiming session enforcement', () => {
  const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const start = settings.indexOf('function _settingsDcgRender(result) {');
  const end = settings.indexOf('async function settingsDcgRefresh()', start);
  const nodes = new Map(['dcg-settings-chip', 'dcg-settings-summary', 'dcg-settings-agents'].map(id => [id, {}]));
  const run = new Function('document', '_settingsEsc', 'result', `${settings.slice(start, end)}_settingsDcgRender(result);`);
  const document = { getElementById: id => nodes.get(id) };
  run(document, esc, { installation: { status: 'working', hooks: { codex: true, claude: null } }, agents: [{ id: 'codex' }, { id: 'claude' }] });
  assert.equal(nodes.get('dcg-settings-chip').textContent, 'Configured');
  assert.match(nodes.get('dcg-settings-summary').textContent, /hooks are configured.*have not been verified.*sandbox containment/);
  assert.match(nodes.get('dcg-settings-agents').innerHTML, /hook configured/);
  assert.match(nodes.get('dcg-settings-agents').innerHTML, /hook state unverified/);
  assert.doesNotMatch(nodes.get('dcg-settings-summary').textContent, /protecting the detected/);
  run(document, esc, { installation: { status: 'hooks-missing', missingHooks: ['codex'], hooks: { codex: false } }, agents: [{ id: 'codex' }] });
  assert.match(nodes.get('dcg-settings-summary').textContent, /hooks are missing/);
});

test('actual pipeline route projects queue and non-queue evidence with original status compatibility', async () => {
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const db = queue.getDb();
  db.prepare('INSERT INTO prompts (id, project, content, status, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(7, 'fixture', '[Fixture] Prompt #7', 'running', JSON.stringify({ destructiveCommandGuard: record(), agentHarness: { sandboxMode: 'workspace-write' } }));
  const handlers = new Map();
  const guard = record();
  const manualGuard = record({ sessionId: 'manual', queueRowId: null, coverage: 'agent-child-shells-uncovered', status: 'uncovered' });
  const active = new Map([
    ['session-a', { slug: 'fixture', runner: 'codex', queueRowId: 7, pid: 42, exitCode: null, startTime: 1, _destructiveCommandGuard: guard }],
    ['manual', { slug: 'fixture', runner: 'codex', pid: 43, exitCode: null, startTime: 1, _destructiveCommandGuard: manualGuard }],
  ]);
  const { mountAgentRoutes } = await import('../src/routes/agent.js');
  mountAgentRoutes({ app: { get: (path, ...fns) => handlers.set(path, fns.at(-1)), post() {}, delete() {}, put() {} },
    config: { projects: { fixture: { path: fixtureRoot } } }, activeCodeProcesses: active, _pipelineDismissedIds: new Set(),
    syncProjectsFromDisk() {}, _getCompletionEntries: () => [], parsePromptNumber: () => '7', parseComplexityLevel: () => 'medium',
    getProjectColor: () => ({ hex: '#fff', colorIndex: 0 }) });
  let rows;
  const response = { type() { return this; }, send(text) { rows = JSON.parse(text); } };
  await handlers.get('/agent/pipeline')({}, response);
  const queued = rows.find(row => row.queueRowId === 7);
  assert.ok(queued, 'queued projection is reachable');
  assert.equal(queued.guardStatus, 'active');
  assert.equal(queued.guardEvidence.currentSession, true);
  assert.equal(queued.guardEvidence.sessionId, 'session-a');
  assert.match(queued.sandboxMessage, /not been observed/);
  assert.match(rows.find(row => row.sessionId === 'manual').guardMessage, /descendants uncovered/);
  active.delete('session-a');
  await handlers.get('/agent/pipeline')({}, response);
  assert.equal(rows.find(row => row.queueRowId === 7).guardEvidence.currentSession, false);
  db.close();
});
