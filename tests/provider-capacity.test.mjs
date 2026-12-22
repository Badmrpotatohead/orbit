import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

describe('the fallback policy reads structured preservation evidence', () => {
  test('preserved work blocks auto-fallback', async () => {
    const { resolveFallbackPolicy } = await import('../src/fallback-policy.js');
    const row = {
      terminal_reason: JSON.stringify({
        headline: 'work preserved',
        evidence: { worktreePreserved: true },
      }),
    };
    const policy = resolveFallbackPolicy(row, { failureReason: 'capacity' });
    assert.equal(policy.autoFallback, false, 'must not re-run over preserved work');
    assert.equal(policy.preservedWork, true);
    assert.ok(policy.evidence.includes('worktreePreserved evidence'));
  });

  test('capacity with no preserved work does auto-fall back', async () => {
    const { resolveFallbackPolicy } = await import('../src/fallback-policy.js');
    const row = {
      terminal_reason: JSON.stringify({
        evidence: { worktreePreserved: false },
      }),
    };
    const policy = resolveFallbackPolicy(row, { failureReason: 'capacity' });
    assert.equal(policy.autoFallback, true);
  });
});
