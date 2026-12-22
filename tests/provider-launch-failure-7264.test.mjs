import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { inspectLaunchCredential, classifyProviderRefusal, createProviderRefusalScanner, launchDeliveryFailure, providerFailureTerminalReason } from '../src/provider-launch-failure.js';
import { resolveFallbackPolicy } from '../src/fallback-policy.js';
import { buildLivenessTerminalReason } from '../src/heartbeat-watchdog.js';
import { executeLatchedLiveMonitorTermination, planLivenessWatchdogDurableReproof, revalidateLiveMonitorTermination, planLiveMonitorTermination, planLiveMonitorPostSettlement } from '../src/live-monitor-termination.js';
function extractFunction(source, name) {
  const marker = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(marker, name);
  const closing = new RegExp(`\\n${marker[1]}}\\r?\\n`, 'g');
  closing.lastIndex = marker.index;
  const end = closing.exec(source);
  assert.ok(end, name);
  return source.slice(marker.index, end.index + marker[1].length + 2);
}

const scratch = new URL('../.orbit/tmp/', import.meta.url);
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(fileURLToPath(scratch), 'provider-7264-'));
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {} }));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const providerForModelStrict = model => String(model).startsWith('claude') ? 'anthropic' : String(model).startsWith('gpt') ? 'openai' : null;

function harness(env = {}) {
  const context = vm.createContext({
    planLiveMonitorTermination, planLiveMonitorPostSettlement, executeLatchedLiveMonitorTermination,
    planLivenessWatchdogDurableReproof, revalidateLiveMonitorTermination,
    activeCodeProcesses: new Map(),
    _terminateVerifiedRunner: async entry => {
      assert.ok(queue.getTerminalReason(entry.queueRowId).failureClass, 'diagnosis persisted before kill');
      return { ok: true };
    },
    _surfaceRecoveredUncommittedWork: () => null,
    _dropOrphanedAutostashForSlug: async () => {},
    _quotaProviderKey: () => 'anthropic',
    inspectLaunchCredential: args => inspectLaunchCredential({ ...args, home: root }),
    providerFailureTerminalReason, resolveFallbackPolicy, providerForModelStrict,
    getSpawnEnv: () => env,
    queueGetById: id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id),
    queueUpdateStatus: queue.updateStatus,
    queueGetTerminalReason: queue.getTerminalReason,
    queueSetTerminalReason: queue.setTerminalReason,
    queueMergeMetadata: (id, patch) => {
      const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id);
      db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.metadata || '{}'), ...patch }), id);
    },
    queueEnqueueFallback: queue.enqueueFallback,
    queueSetFallbackTo: (id, newId) => {
      const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id);
      db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.metadata || '{}'), fallback_to: newId }), id);
    },
    config: { projects: {}, modelTiers: { high: { fallbackModel: 'gpt-5.4' } } },
    parseComplexityLevel: () => 'high', promptNumberFromRow: row => row.prompt_number,
    resolveVerdict: () => 'failed', _promptOwnedCommitsOnly: () => [], fetchGitCommitsAsync: async () => [],
    detectTerminalQuotaSignature: text => classifyProviderRefusal(text)?.failureClass === 'quota',
    resolveClaudeCliAsync: async () => null, resolveCodexBinaryAsync: async () => null,
    execFileAsync: async () => { throw new Error('fixture native store absent'); },
    broadcastDeployEvent: () => {}, log: () => {},
  });
  for (const name of ['resolveFallbackTierModel', 'maybeTriggerQuotaFallback', '_providerCredentialPreflight', '_requestLiveMonitorTermination', '_settleLiveMonitorTerminationAfterCanonicalExit']) {
    vm.runInContext(extractFunction(server, name), context);
  }
  return context;
}

function sourceRow(status = 'failed', extra = {}) {
  const id = Number(db.prepare(`INSERT INTO prompts (project, content, status, model, metadata, launch_attempt_id)
    VALUES ('fixture', ?, ?, 'claude-sonnet-4-6', ?, 'attempt-7264')`).run(
    '[Orbit] Prompt #7264 — provider fixture\ncomplexity: high', status, JSON.stringify(extra)).lastInsertRowid);
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

for (const [prose, failureClass] of [
  ["You've hit your usage limit", 'quota'],
  ['You have 2 usage limit resets available. Run /usage to use one', 'quota'],
  ['OAuth token has expired. Please run /login', 'auth'],
]) test(`refusal settles and enqueues a different provider: ${failureClass} ${prose}`, async () => {
  const scan = createProviderRefusalScanner();
  assert.equal(scan(prose.slice(0, 8)), null);
  const failure = scan(prose.slice(8));
  assert.equal(failure.failureClass, failureClass);
  const row = sourceRow('running');
  const entry = { slug: row.project, queueRowId: row.id, sessionId: 'session', launchAttemptId: row.launch_attempt_id, pid: 12345, exitCode: null };
  db.prepare('UPDATE prompts SET owner_pid = ?, owner_session_id = ? WHERE id = ?').run(entry.pid, entry.sessionId, row.id);
  const context = harness();
  context.activeCodeProcesses.set(entry.sessionId, entry);
  entry._providerFailure = failure;
  assert.equal(await context._requestLiveMonitorTermination({ entry, sessionId: entry.sessionId,
    kind: 'liveness-watchdog', reason: 'quiet timeout' }), true);
  assert.equal(entry._liveMonitorTermination.kind, failureClass, 'watchdog yields to classified provider cause');
  assert.equal(queue.getTerminalReason(row.id).failureClass, failureClass);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(row.id);
  // Simulate the generic exit classifier replacing the reason, then exercise
  // the real post-settlement handler restoring it before fallback.
  queue.setTerminalReason(row.id, { state: 'ATTRIBUTION_NONE', headline: 'No attributable commit' });
  assert.equal(resolveFallbackPolicy(row, { failureReason: failureClass }).autoFallback, true);
  await context._settleLiveMonitorTerminationAfterCanonicalExit(entry);
  const successor = db.prepare('SELECT * FROM prompts WHERE fallback_from = ?').get(row.id);
  assert.ok(successor);
  assert.notEqual(providerForModelStrict(successor.model), providerForModelStrict(row.model));
  assert.equal(queue.getTerminalReason(row.id).failureClass, failureClass);
  assert.equal(await context.maybeTriggerQuotaFallback(entry, failure.message, 'anthropic', { failureReasonOverride: failureClass }), false);
});

test('unavailable shared Claude login fails before claim and never consumes a pool slot', async () => {
  const row = sourceRow('pending');
  const env = { CLAUDE_CONFIG_DIR: join(root, 'missing-isolated') };
  const context = harness(env);
  const gate = await context._providerCredentialPreflight(row.project, row, { runner: 'claude', provider: 'anthropic', model: row.model });
  assert.equal(gate.failureClass, 'auth');
  assert.match(gate.message, /normal terminal.*run claude.*\/login/);
  assert.equal(context.queueGetById(row.id).status, 'superseded');
  assert.equal(queue.getTerminalReason(row.id).failureClass, 'auth');
  assert.equal(context.queueGetById(row.id).owner_pid, null);
  assert.ok(db.prepare('SELECT id FROM prompts WHERE fallback_from = ?').get(row.id));
  const start = spawnSource.indexOf('// Check the actual child credential path');
  assert.ok(start > 0 && start < spawnSource.indexOf('_isoProvisionDependencyPoolAsync({'));
  assert.ok(start < spawnSource.indexOf("classifyLaunchPreflightGate('queue-claim')"));
  const preclaim = spawnSource.slice(start, spawnSource.indexOf("classifyLaunchPreflightGate('repository-quarantine')", start));
  assert.match(preclaim, /if \(gate\??\.ok === false\) return/);
  assert.doesNotMatch(preclaim, /_reserveDispatchSlot|isolationClaimHook/);
});

test('Claude credential checks delegate to CLI status without opening any file', () => {
  const secret = 'fixture-access-secret';
  for (const env of [{}, { CLAUDE_CONFIG_DIR: join(root, 'isolated') }]) {
    const result = inspectLaunchCredential({ runner: 'claude', env, home: root,
      read: () => assert.fail('must not open Claude credentials'), exists: () => assert.fail('CLI status is authoritative') });
    assert.equal(result.nativeStorePossible, true);
    assert.equal(result.failureClass, 'auth');
    assert.match(result.message, /normal terminal.*run claude.*\/login/);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  assert.equal(inspectLaunchCredential({ runner: 'codex', env: { CODEX_HOME: root }, read: () => '{}' }).ok, false);
  assert.equal(inspectLaunchCredential({ runner: 'codex', env: { OPENAI_API_KEY: secret } }).ok, true);
});

test('preserved work wins over provider refusal and fallback', async () => {
  const row = sourceRow();
  const existing = { state: 'WORK_NOT_COMMITTED', failureClass: 'ATTRIBUTION_FAILURE', headline: 'Preserved edits', evidence: { worktreePreserved: true } };
  queue.setTerminalReason(row.id, existing);
  const failure = { failureClass: 'auth', message: 'Authentication failed' };
  assert.deepEqual(providerFailureTerminalReason(existing, failure), existing);
  assert.equal(await harness().maybeTriggerQuotaFallback({ queueRowId: row.id }, failure.message, 'anthropic', { failureReasonOverride: 'auth' }), false);
  assert.equal(db.prepare('SELECT count(*) n FROM prompts WHERE fallback_from = ?').get(row.id).n, 0);
});

test('watchdog cannot replace a classified cause', () => {
  const original = providerFailureTerminalReason({}, { failureClass: 'auth', message: 'Missing credential' });
  const result = buildLivenessTerminalReason({ existingReason: original, evidence: {}, reason: 'quiet' });
  assert.equal(result.failureClass, 'auth');
  assert.equal(result.headline, original.headline);
});

test('short launch grace needs explicit undelivered state; slow delivered agents survive', () => {
  const state = { startedAt: 100, inputAccepting: true, delivered: false, acknowledged: false };
  assert.equal(launchDeliveryFailure({ _launchDelivery: state }, { now: 20_000 }), null);
  assert.equal(launchDeliveryFailure({ _launchDelivery: state }, { now: 31_000 }).failureClass, 'startup_failure');
  for (const change of [{ delivered: true }, { acknowledged: true }, { inputAccepting: false }, { delivered: undefined }]) {
    assert.equal(launchDeliveryFailure({ _launchDelivery: { ...state, ...change } }, { now: 100_000 }), null);
  }
  assert.equal(launchDeliveryFailure({ acceptingInput: true, acknowledgement: 'none', queueDepth: 0 }, { now: 100_000 }), null);
});

test('refusal scanner rejects quoted discussion, tool output, and transient rate limits', () => {
  for (const text of ['The test should emit "You\'ve hit your usage limit"', '429 Too many requests; retrying',
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: "You've hit your usage limit" } }),
    JSON.stringify({ type: 'assistant', message: { content: "You've hit your usage limit" } })]) {
    assert.equal(classifyProviderRefusal(text), null);
  }
  assert.equal(classifyProviderRefusal(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit" } })).failureClass, 'quota');
  assert.equal(classifyProviderRefusal('\u001b[31mAuthentication failed\u001b[0m').failureClass, 'auth');
});

test('MCP login warnings never impersonate model-provider authentication failures', () => {
  for (const warning of [
    '⚠ The chris_mac MCP server is not logged in. Run `codex mcp login chris_mac`.',
    'The foreplay_mcp MCP server is not logged in. Run `codex mcp login foreplay_mcp`.',
    'not logged in. Run `codex mcp login orbit_pc`.',
  ]) assert.equal(classifyProviderRefusal(warning), null);

  const scan = createProviderRefusalScanner();
  assert.equal(scan('not logged in', 'stdout'), null, 'ambiguous PTY fragment waits for provider evidence');
  assert.equal(scan('. Run `codex mcp login orbit_pc`.\n', 'stdout'), null, 'completed MCP warning stays non-terminal');

  assert.equal(classifyProviderRefusal('You are not logged in. Please run /login.').failureClass, 'auth');
  assert.equal(classifyProviderRefusal('Not logged in. Run codex login.').failureClass, 'auth');
});

test('task prose beginning with unauthorized never impersonates a provider response', () => {
  for (const prose of [
    'unauthorized/unavailable modules remain disabled and membership validation holds',
    'Unauthorized users must see the sign-in screen.',
    'Unauthorized access should be covered by regression tests.',
  ]) assert.equal(classifyProviderRefusal(prose), null);

  for (const refusal of [
    '401 Unauthorized',
    'Unauthorized',
    'Unauthorized.',
    'Unauthorized request',
    'Unauthorized request: invalid bearer token',
  ]) assert.equal(classifyProviderRefusal(refusal).failureClass, 'auth');
});


test('missing credentials stay failed with auth cause when no fallback is configured', async () => {
  const row = sourceRow('pending');
  const context = harness({ CLAUDE_CONFIG_DIR: join(root, 'absent') });
  context.config.modelTiers.high.fallbackModel = null;
  const result = await context._providerCredentialPreflight(row.project, row, { runner: 'claude', provider: 'anthropic', model: row.model });
  assert.equal(result.failureClass, 'auth');
  assert.equal(context.queueGetById(row.id).status, 'failed');
  assert.equal(context.queueGetById(row.id).owner_pid, null);
  assert.equal(queue.getTerminalReason(row.id).failureClass, 'auth');
});

test('refusal arriving during a watchdog kill promotes the same exact request', async () => {
  const row = sourceRow('running');
  const entry = { slug: row.project, queueRowId: row.id, sessionId: 'in-flight', launchAttemptId: row.launch_attempt_id, pid: 12345, exitCode: null };
  db.prepare('UPDATE prompts SET owner_pid = ?, owner_session_id = ? WHERE id = ?').run(entry.pid, entry.sessionId, row.id);
  const context = harness();
  context.activeCodeProcesses.set(entry.sessionId, entry);
  entry._liveMonitorTermination = planLiveMonitorTermination({ row: context.queueGetById(row.id), entry, activeEntry: entry,
    sessionId: entry.sessionId, launchAttemptId: entry.launchAttemptId, kind: 'liveness-watchdog', reason: 'quiet' }).request;
  const original = entry._liveMonitorTermination;
  entry._providerFailure = { failureClass: 'auth', message: 'Expired credential' };
  assert.equal(await context._requestLiveMonitorTermination({ entry, sessionId: entry.sessionId, kind: 'auth', reason: 'Expired credential' }), true);
  assert.equal(entry._liveMonitorTermination, original);
  assert.equal(original.kind, 'auth');
  assert.equal(queue.getTerminalReason(row.id).failureClass, 'auth');
});
