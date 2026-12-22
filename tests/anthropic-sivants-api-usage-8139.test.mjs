import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });
const testDir = mkdtempSync(join(scratchRoot, 'anthropic-sivants-api-usage-8139-'));
process.env.ORBIT_CONFIG_DIR = testDir;
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projects: {}, settings: {} }));

const queue = await import('../src/queue.js');
await queue.initQueue();
const { __apiUsageTokensTest } = await import('../src/server.js');

test.after(() => {
  try { queue.getDb().close(); } catch {}
  rmSync(testDir, { recursive: true, force: true });
});

test('the real API usage recorder stores tokens from an Anthropic Sivants response', async () => {
  const callAnthropicSivantsResponse = {
    candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] }, finishReason: 'end_turn' }],
    stop_reason: 'end_turn',
    usageMetadata: {
      promptTokenCount: 41,
      candidatesTokenCount: 17,
    },
  };

  __apiUsageTokensTest._recordApiUsage({
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    callType: 'semantic_diff',
    billingSource: 'sivants',
    response: callAnthropicSivantsResponse,
  });
  await new Promise((resolve) => setImmediate(resolve));

  const rows = queue.getDb().prepare(`
    SELECT provider, model, call_type, prompt_tokens, completion_tokens, cache_read_input_tokens
    FROM api_usage
    WHERE provider = 'anthropic' AND model = 'claude-haiku-5-5' AND call_type = 'semantic_diff'
  `).all();

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    call_type: 'semantic_diff',
    prompt_tokens: 41,
    completion_tokens: 17,
    cache_read_input_tokens: 0,
  });
});
