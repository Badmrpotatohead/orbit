// #8579 — a queued task with no coding agent available WAITS. Orbit's own model
// (the old executeApolloFallback: Sivants proxy / Google key) never runs it, and
// the row is never failed for the lack of an agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const testDir = join(tmpdir(), `orbit-no-agent-${randomUUID()}`);
const projectsRoot = join(testDir, 'projects');
mkdirSync(projectsRoot, { recursive: true });
writeFileSync(join(testDir, 'config.json'), `${JSON.stringify({ projectsRoot })}\n`);
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const tier = await import('../src/local-model-tier.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(?:js|mjs|cjs|html)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

test('Orbit own-model builder is deleted from src: no executor, gate, flag or in-process runner id', () => {
  const banned = [
    'executeApolloFallback',
    'isApolloFallbackAllowed',
    'allow_apollo_fallback',
    '_claudeAuthFallbackPending',
    '_handleAuthFallbackAfterClose',
    'apollo-fallback',
    'apolloInProcess',
    'flash-fallback',
  ];
  const offenders = [];
  for (const file of walk(join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const term of banned) if (text.includes(term)) offenders.push(`${file.slice(ROOT.length)}: ${term}`);
  }
  assert.deepEqual(offenders, []);
});

test('the hold reason, message and backoff are one exported contract next to the local-tier hold', () => {
  assert.equal(tier.NO_AGENT_AVAILABLE_HOLD_REASON, 'no_agent_available');
  assert.equal(tier.NO_AGENT_RETRY_BACKOFF_MS, tier.LOCAL_TIER_RETRY_BACKOFF_MS);
  assert.equal(
    tier.noAgentAvailableMessage('Claude Code'),
    'Waiting for a coding agent. Install or sign in to Claude Code and this task starts.',
  );
  assert.match(tier.noAgentAvailableMessage(''), /Waiting for a coding agent\. Install or sign in to a coding agent/);
});

test('every missing-agent branch parks the row on no_agent_available instead of failing it', () => {
  const source = read('src/spawn/spawn-claude-code.js');
  const helperAt = source.indexOf('const holdForNoAgentAvailable =');
  assert.ok(helperAt > 0, 'the shared hold helper must exist');
  const helper = source.slice(helperAt, source.indexOf('\n  };\n', helperAt));
  assert.match(helper, /releaseLock\(sessionId\)/);
  assert.match(helper, /queueSetPreLaunchHold\(row\.id, NO_AGENT_AVAILABLE_HOLD_REASON, message, \{/);
  assert.match(helper, /launchAttemptId: claim\.launchAttemptId/);
  assert.match(helper, /queueScheduleLifecycleRecheck\(row\.id, \{[\s\S]*NO_AGENT_RETRY_BACKOFF_MS/);
  assert.match(helper, /claim\.released = true/);
  assert.doesNotMatch(helper, /queueUpdateStatus|failLaunchSetup/, 'the hold must never fail the row');

  const stages = [
    ['Claude Code', 'claude-cli-resolution'],
    ['Claude Code', 'claude-cli-unavailable'],
    ['Codex', 'codex-binary-resolution'],
    ['Antigravity', 'antigravity-cli-resolution'],
    ['CodeWhale', 'codewhale-binary-resolution'],
    ['Grok', 'grok-binary-resolution'],
    ['Muse Code', 'muse-binary-resolution'],
    ['OpenCode', 'opencode-binary-resolution'],
    ['Command Code', 'commandcode-binary-resolution'],
    ['a coding agent', 'orbit-apollo-tier'],
    ['a coding agent', 'gemini-apikey-no-agent'],
  ];
  for (const [agent, stage] of stages) {
    const callAt = source.indexOf(`holdForNoAgentAvailable('${agent}', '${stage}'`);
    assert.ok(callAt > 0, `${stage} must hold through holdForNoAgentAvailable`);
    const exitAt = source.indexOf(`return _exitPreRegistration('${stage}', holdMsg`, callAt);
    assert.ok(exitAt > callAt && exitAt - callAt < 400, `${stage} must exit through the pre-registration gate right after the hold`);
    // The old failing exits are gone (Codex keeps its probe-failed release-to-pending exit, which is not a failure).
    if (stage !== 'codex-binary-resolution') assert.doesNotMatch(source, new RegExp(`_exitPreRegistration\\('${stage}', (?:errMsg|_fbErrMsg)`), `${stage} must not exit with a failure message`);
    const branch = source.slice(Math.max(0, callAt - 700), exitAt);
    assert.doesNotMatch(branch, /queueUpdateStatus\(row\.id, 'failed'/, `${stage} must not fail the row`);
  }
  assert.doesNotMatch(source, /Claude Code not found\. Install it with/);
  assert.doesNotMatch(source, /Primary model unavailable; refusing/);
});

test('the Claude auth-failure exit holds the row instead of handing it to a second model', () => {
  const server = read('src/server.js');
  const at = server.indexOf("reason=no-agent-available-hold");
  assert.ok(at > 0);
  const block = server.slice(at, at + 3500);
  assert.match(block, /_claudeAuthConsecFails\+\+/, 'the circuit-breaker bookkeeping is kept');
  assert.match(block, /_claudeCliFound = false/);
  assert.match(block, /queueSetPreLaunchHold\(row\.id, NO_AGENT_AVAILABLE_HOLD_REASON/);
  assert.match(block, /queueScheduleLifecycleRecheck\(row\.id/);
  assert.doesNotMatch(block.slice(0, block.indexOf('return; // triggers finally')), /queueUpdateStatus\([^)]*'failed'/);
});

test('the waiting tick re-offers a no_agent_available row on the existing lifecycle recheck', () => {
  const server = read('src/server.js');
  const at = server.indexOf('meta?.preLaunchHold?.reason === NO_AGENT_AVAILABLE_HOLD_REASON');
  assert.ok(at > 0, 'the waiting tick must know about the no-agent hold or the row is stranded');
  const block = server.slice(at - 200, at + 1600);
  assert.match(block, /next_recheck_at/);
  assert.match(block, /queueReleasePreLaunchHold\(entry\.id, _waitHoldReason, \{ keepApproval: true \}\)/);
});

test('a held row sits in waiting with its approval, is never failed, and is released back to pending', () => {
  const project = `no-agent-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #1 - needs an agent');

  const message = tier.noAgentAvailableMessage('Codex');
  assert.equal(queue.setPreLaunchHold(id, tier.NO_AGENT_AVAILABLE_HOLD_REASON, message, { project, queueRowId: id }), true);
  queue.scheduleLifecycleRecheck(id, { nextRecheckAt: new Date(Date.now() + tier.NO_AGENT_RETRY_BACKOFF_MS).toISOString() });

  let row = queue.getById(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.error, message);
  assert.ok(row.next_recheck_at, 'the bounded recheck is scheduled');
  assert.equal((typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata)).preLaunchHold.reason, 'no_agent_available');
  assert.equal(queue.dequeue(project), null, 'a waiting row is not claimable');

  assert.equal(queue.releasePreLaunchHold(id, tier.NO_AGENT_AVAILABLE_HOLD_REASON, { keepApproval: true }), true);
  row = queue.getById(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1, 'approval is kept across the re-offer');
});

test('a run that exited on a Claude auth failure goes running to pending to the same waiting hold', () => {
  const project = `no-agent-auth-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #2 - auth exit');
  queue.updateStatus(id, 'running');
  assert.equal(queue.getById(id).status, 'running');

  // The finalizer's reset (mirrors the Codex clean-bail retry), then the shared hold.
  const message = tier.noAgentAvailableMessage('Claude Code');
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'pending', launch_state = NULL, launch_attempt_id = NULL,
           error = ?, stderr = NULL
     WHERE id = ? AND status = 'running'
  `).run(message, id);
  assert.equal(queue.setPreLaunchHold(id, tier.NO_AGENT_AVAILABLE_HOLD_REASON, message, { project, queueRowId: id }), true);

  const row = queue.getById(id);
  assert.equal(row.status, 'waiting');
  assert.equal((typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata)).preLaunchHold.reason, 'no_agent_available');
  assert.notEqual(row.status, 'failed');
});
