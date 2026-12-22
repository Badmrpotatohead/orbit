import test from 'node:test';
import assert from 'node:assert/strict';
import { fallbackRetryLabel, resolveFallbackPolicy } from '../src/fallback-policy.js';

test('preserved work failures never auto-fallback and identify their evidence', () => {
  const result = resolveFallbackPolicy({
    commit_verified_hash: 'e94d374c',
    terminal_reason: JSON.stringify({ code: 'COMMIT_BOUNDARY_MISMATCH' }),
    error: 'work is preserved in the worktree',
  }, { failureReason: 'quota' });
  assert.equal(result.autoFallback, false);
  assert.equal(result.preservedWork, true);
  assert.deepEqual(result.evidence, ['commit_verified_hash', 'COMMIT_BOUNDARY_MISMATCH', 'worktree guard note']);
});

test('only no-work launch, setup, quota, auth, and spawn failures auto-fallback', () => {
  assert.equal(resolveFallbackPolicy({}, { failureReason: 'launch_failed' }).autoFallback, true);
  assert.equal(resolveFallbackPolicy({}, { failureReason: 'failed_setup' }).autoFallback, true);
  assert.equal(resolveFallbackPolicy({}, { failureReason: 'quota' }).autoFallback, true);
  assert.equal(resolveFallbackPolicy({}, { failureReason: 'unknown' }).autoFallback, false);
});

test('deterministic payload ceiling refusal never queues a cross-provider fallback', () => {
  const result = resolveFallbackPolicy({
    launch_stage_reason: 'Queued spawn payload too large: 30259 bytes exceeds 30000 byte ceiling',
  }, { failureReason: 'failed_setup' });
  assert.equal(result.autoFallback, false);
  assert.deepEqual(result.evidence, ['deterministic payload limit']);
});

test('fallback display retains its authoritative parent prompt number', () => {
  assert.equal(fallbackRetryLabel({ authoritative_prompt_number: '5613', id: 9853 }), '#5613 · retry');
});
