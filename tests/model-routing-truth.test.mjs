import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-model-routing-truth-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir, projects: {} }));
process.env.ORBIT_CONFIG_DIR = testDir;

const { normalizeQueueRoutingRequest } = await import('../src/model-routing-truth.js');
const queue = await import('../src/queue.js');
await queue.initQueue();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('omitted structured complexity preserves an inline low tag byte-for-byte', () => {
  const content = '[Orbit] Prompt #NEXT — truth fixture\ncomplexity: low\naudit: false\n\nKeep this exact prompt.';
  const result = normalizeQueueRoutingRequest({ content });
  assert.equal(result.ok, true);
  assert.equal(result.content, content);
  assert.equal(result.requestedComplexity, 'low');
  assert.equal(result.routingRequest.complexitySource, 'content-tag');
});

test('complexity and explicit model remain independent request dimensions', () => {
  const content = '[Orbit] Prompt #NEXT — explicit route\ncomplexity: high\naudit: false\nmodel: gpt-5.6-terra';
  const result = normalizeQueueRoutingRequest({ content });
  assert.equal(result.ok, true);
  assert.equal(result.requestedComplexity, 'high');
  assert.equal(result.requestedModel, 'gpt-5.6-terra');
  assert.equal(result.routingRequest.modelSource, 'content-tag');
});

test('conflicting structured and inline routing fails instead of rewriting the prompt', () => {
  const complexity = normalizeQueueRoutingRequest({
    content: '[Orbit] Prompt #NEXT — conflict\ncomplexity: low\naudit: false',
    complexity: 'medium',
  });
  assert.equal(complexity.ok, false);
  assert.equal(complexity.code, 'ROUTING_COMPLEXITY_CONFLICT');

  const model = normalizeQueueRoutingRequest({
    content: '[Orbit] Prompt #NEXT — conflict\ncomplexity: high\naudit: false\nmodel: gpt-5.6-terra',
    model: 'claude-sonnet-5',
  });
  assert.equal(model.ok, false);
  assert.equal(model.code, 'ROUTING_MODEL_CONFLICT');
});

test('accepted process registration records actual model, provider, runner, and harness', () => {
  const project = `truth-${randomUUID()}`;
  const routingTruth = {
    requested: { model: 'gpt-5.6-terra', complexity: 'medium', harness: 'opencode' },
    resolved: { model: 'gpt-5.6-terra', provider: 'openai', runner: 'opencode', harness: 'opencode' },
    actual: null,
  };
  const id = queue.enqueue(
    project,
    '[Orbit] Prompt #NEXT — accepted route\ncomplexity: medium\nmodel: gpt-5.6-terra',
    { routingTruth, resolvedModel: 'gpt-5.6-terra', resolvedProvider: 'openai', resolvedRunner: 'opencode' },
    'pending',
    'gpt-5.6-terra',
  );
  const claim = queue.claimPromptForRunner(id, { source: 'model-truthfulness-test' });
  assert.equal(claim.ok, true);
  assert.equal(queue.markLaunchRunning(id, {
    pid: process.pid,
    sessionId: `truth-q${id}`,
    runner: 'opencode',
    model: 'gpt-5.6-terra',
    provider: 'openai',
    harness: 'opencode',
    launchAttemptId: claim.row.launch_attempt_id,
  }), true);

  const row = queue.getById(id);
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  assert.deepEqual(metadata.routingTruth.actual, {
    model: 'gpt-5.6-terra',
    provider: 'openai',
    runner: 'opencode',
    harness: 'opencode',
  });
  assert.equal(metadata.actualRunner, 'opencode');
  assert.equal(metadata.actualModel, 'gpt-5.6-terra');
  assert.equal(metadata.canonicalRunIdentity.runner, 'opencode');
  assert.equal(metadata.canonicalRunIdentity.model, 'gpt-5.6-terra');
});
