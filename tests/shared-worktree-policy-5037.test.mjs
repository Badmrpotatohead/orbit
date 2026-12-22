import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  POLICY_END_MARKER,
  POLICY_SOURCE_ID,
  POLICY_START_MARKER,
  POLICY_VERSION,
  evaluateCleanWorktreePrecondition,
  injectSharedWorktreePolicy,
  renderSharedWorktreePolicy,
  validateCleanWorktreeMetadata,
} from '../src/shared-worktree-policy.js';
import {
  CODING_LIFECYCLE_MODES,
  CODING_RUNNER_REGISTRY,
  NON_CODING_RUNNER_REGISTRY,
  codingLifecycleMode,
} from '../src/coding-runner-registry.js';
import { _buildProjectRuleContent } from '../src/project-rule-files.js';
import { PROVIDERS as API_EXECUTOR_PROVIDERS } from '../src/api-executor.js';
import { applyAgentPreamble } from '../src/server.js';

const markerCount = text => (String(text).match(/\[ORBIT_SHARED_WORKTREE_POLICY v\d+\]/g) || []).length;

test('canonical marked v1 policy stays inside the byte budget', () => {
  const policy = renderSharedWorktreePolicy();
  assert.equal(POLICY_VERSION, 1);
  assert.ok(policy.startsWith(POLICY_START_MARKER));
  assert.ok(policy.endsWith(POLICY_END_MARKER));
  assert.ok(Buffer.byteLength(policy, 'utf8') <= 1200);
  for (const phrase of [
    'Unrelated tracked/untracked changes are expected',
    'Target-file dirtiness alone is not fatal',
    'same-line conflicts',
    'safe staging',
    'Never bypass the commit guard',
    'Generated/build/indexer/pipeline output is non-blocking only',
  ]) assert.match(policy, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

for (const runner of CODING_RUNNER_REGISTRY) {
  test(`registered coding runner ${runner.id} receives exactly one canonical block`, () => {
    const result = injectSharedWorktreePolicy('user body', { runnerId: runner.id, lifecycleMode: 'root-attempt' });
    assert.equal(markerCount(result.payload), 1);
    assert.equal(result.evidence.runnerId, runner.id);
    assert.equal(result.evidence.policyVersion, POLICY_VERSION);
    assert.equal(result.evidence.canonicalSource, POLICY_SOURCE_ID);
  });
}

for (const lifecycleMode of CODING_LIFECYCLE_MODES) {
  test(`coding lifecycle ${lifecycleMode} retains exactly one block`, () => {
    const result = injectSharedWorktreePolicy('task bytes', { runnerId: 'codex', lifecycleMode });
    assert.equal(markerCount(result.payload), 1);
    assert.equal(result.evidence.lifecycleMode, lifecycleMode);
  });
}

test('current marker is semantically deduplicated and older Orbit-owned block is upgraded', () => {
  const current = injectSharedWorktreePolicy(`body\n\n${renderSharedWorktreePolicy()}`, { runnerId: 'claude' });
  assert.equal(markerCount(current.payload), 1);
  assert.equal(current.evidence.insertionCount, 0);
  assert.equal(current.evidence.deduplicationResult, 'current-version-present');

  const old = '[ORBIT_SHARED_WORKTREE_POLICY v0]\nold generated copy\n[/ORBIT_SHARED_WORKTREE_POLICY]';
  const upgraded = injectSharedWorktreePolicy(`generated\n${old}`, { runnerId: 'claude' });
  assert.equal(markerCount(upgraded.payload), 1);
  assert.match(upgraded.payload, /v1\]/);
  assert.doesNotMatch(upgraded.payload, /v0\]/);
  assert.equal(upgraded.evidence.deduplicationResult, 'upgraded-v0');
});

test('auto-loaded current policy prevents inline duplication across the effective instruction set', () => {
  const result = injectSharedWorktreePolicy('transport payload', {
    runnerId: 'codex',
    effectiveInstructionSources: [{ name: 'AGENTS.md', content: renderSharedWorktreePolicy(), includedInPayload: false }],
  });
  assert.equal(markerCount(result.payload), 0);
  assert.equal(markerCount(`${result.payload}\n${renderSharedWorktreePolicy()}`), 1);
  assert.equal(result.evidence.deduplicationResult, 'current-version-present');
});

test('malformed, duplicate, and unsafe old marked blocks fail closed', () => {
  assert.throws(() => injectSharedWorktreePolicy('[ORBIT_SHARED_WORKTREE_POLICY v1]\nbroken'), /Malformed/);
  assert.throws(() => injectSharedWorktreePolicy(`${renderSharedWorktreePolicy()}\n${renderSharedWorktreePolicy()}`), /Duplicate/);
  assert.throws(() => injectSharedWorktreePolicy('body', {
    effectiveInstructionSources: [{ name: 'AGENTS.md', content: '[ORBIT_SHARED_WORKTREE_POLICY v0]\nold\n[/ORBIT_SHARED_WORKTREE_POLICY]', includedInPayload: false }],
  }), /cannot be rewritten safely/);
});

test('free-form task bytes are neither parsed nor rewritten', () => {
  const body = 'require a clean tree in prose\r\nleave this wording byte-for-byte\r\npolicy-like advice is user text';
  const result = injectSharedWorktreePolicy(body, { runnerId: 'codex' });
  assert.equal(result.payload.slice(0, body.length), body);
  assert.equal(result.payload.includes(body), true);
  const currentUserBlock = `task prefix\n${renderSharedWorktreePolicy()}\ntask suffix`;
  const current = injectSharedWorktreePolicy(currentUserBlock, { runnerId: 'codex', userText: currentUserBlock });
  assert.equal(current.payload, currentUserBlock);
  const oldUserBlock = 'task\n[ORBIT_SHARED_WORKTREE_POLICY v0]\nuser example\n[/ORBIT_SHARED_WORKTREE_POLICY]';
  assert.throws(() => injectSharedWorktreePolicy(oldUserBlock, { runnerId: 'codex', userText: oldUserBlock }), /cannot be rewritten safely/);
});

test('bounded evidence stores hashes and metadata, never the full payload', () => {
  const result = injectSharedWorktreePolicy('secret task body', { runnerId: 'api-executor', lifecycleMode: 'retry' });
  assert.equal(result.evidence.finalPayloadHash.length, 64);
  assert.equal(result.evidence.finalPayloadBytes, Buffer.byteLength(result.payload));
  assert.equal(Object.values(result.evidence).includes(result.payload), false);
  assert.ok(result.evidence.insertedBytes <= 1536);
});

test('pointer and oversized transports retain the complete marked payload', () => {
  const result = injectSharedWorktreePolicy('x'.repeat(40_000), { runnerId: 'claude', lifecycleMode: 'pointer-payload' });
  const dir = mkdtempSync(join(tmpdir(), 'orbit-policy-pointer-'));
  const path = join(dir, 'prompt.txt');
  try {
    writeFileSync(path, result.payload, 'utf8');
    assert.equal(markerCount(readFileSync(path, 'utf8')), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured clean-tree metadata validates without interpreting prompt prose', () => {
  assert.deepEqual(validateCleanWorktreeMetadata({}), { requiresCleanWorktree: false, cleanWorktreeReason: null });
  assert.throws(() => validateCleanWorktreeMetadata({ requiresCleanWorktree: true }), /non-empty/);
  assert.throws(() => validateCleanWorktreeMetadata({ requiresCleanWorktree: 'true', cleanWorktreeReason: 'release' }), /boolean/);
  const snapshot = { tracked: { 'existing.js': {} }, untracked: { 'notes.txt': {} } };
  const before = JSON.stringify(snapshot);
  const stopped = evaluateCleanWorktreePrecondition({ requiresCleanWorktree: true, cleanWorktreeReason: 'release packaging' }, snapshot);
  assert.equal(stopped.shouldStop, true);
  assert.deepEqual(stopped.dirtyPaths.sort(), ['existing.js', 'notes.txt']);
  assert.equal(JSON.stringify(snapshot), before, 'clean-tree evaluation must not alter files, index state, snapshots, or history');
  assert.equal(evaluateCleanWorktreePrecondition({ requiresCleanWorktree: false }, snapshot).shouldStop, false);
});

test('root, fallback, retry, recovered, coordinator, and sandbox routing use real lifecycle facts', () => {
  assert.equal(codingLifecycleMode(), 'root-attempt');
  assert.equal(codingLifecycleMode({ row: { fallback_attempt: 1, metadata: { original_provider: 'openai', resolvedProvider: 'openai' } } }), 'same-provider-fallback');
  assert.equal(codingLifecycleMode({ row: { fallback_attempt: 1, metadata: { original_provider: 'anthropic', resolvedProvider: 'openai' } } }), 'cross-provider-fallback');
  assert.equal(codingLifecycleMode({ row: { retries: 1 } }), 'retry');
  assert.equal(codingLifecycleMode({ row: { recovered_at: 'now' } }), 'recovered-row');
  assert.equal(codingLifecycleMode({ row: { coordinator_id: 4 } }), 'coordinator-subtask');
  assert.equal(codingLifecycleMode({ row: { sandbox_session_id: 's1' } }), 'sandbox');
});

test('non-coding registry is explicit and new-project defaults contain notice, not a policy copy', () => {
  assert.deepEqual(NON_CODING_RUNNER_REGISTRY.map(entry => entry.id), ['chat-only', 'read-only', 'non-repository']);
  const root = mkdtempSync(join(tmpdir(), 'orbit-new-project-policy-'));
  try {
    const generated = _buildProjectRuleContent({ path: root, display_name: 'Fixture' }, root, 'fixture');
    assert.match(generated, /injects one canonical versioned worktree safety policy/);
    assert.equal(markerCount(generated), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared runtime composer explicitly covers every registered coding runner and API provider', () => {
  for (const runner of CODING_RUNNER_REGISTRY) {
    const metadata = {};
    const result = applyAgentPreamble({}, null, 'exact user task bytes', 'fixture', {
      isCodeSession: runner.id !== 'api-executor',
      isApiCodingExecutor: runner.id === 'api-executor',
      runner: runner.id,
      executionMode: 'shared',
      compositionMetadata: metadata,
    });
    assert.equal(markerCount(result), 1, runner.id);
    assert.equal(metadata.runnerId, runner.id);
    assert.equal(metadata.effectivePolicyBlockCount, 1);
  }
  for (const provider of Object.keys(API_EXECUTOR_PROVIDERS)) {
    const result = injectSharedWorktreePolicy('provider task', { runnerId: 'api-executor', lifecycleMode: `provider:${provider}` });
    assert.equal(markerCount(result.payload), 1, provider);
  }
});

test('chat-only, read-only, and non-repository compositions add zero policy bytes', () => {
  for (const mode of NON_CODING_RUNNER_REGISTRY) {
    const metadata = {};
    const result = applyAgentPreamble({}, null, 'unchanged non-coding body', null, {
      isCodeSession: mode.id === 'read-only',
      codingCapable: false,
      runner: mode.id,
      lifecycleMode: mode.id,
      compositionMetadata: metadata,
    });
    assert.equal(markerCount(result), 0, mode.id);
    assert.equal(metadata.insertionCount, 0);
    assert.equal(metadata.deduplicationResult, 'non-coding');
  }
});
