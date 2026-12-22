import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const mcpSrc = readFileSync(join(process.cwd(), 'src', 'mcp-server.js'), 'utf8').replace(/\r\n/g, '\n');
const serverSrc = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const flowSrc = readFileSync(join(process.cwd(), 'src', 'prompt-review-flow.js'), 'utf8').replace(/\r\n/g, '\n');

test('orbit_get_review_detail is registered and dispatches through in-process queue db', () => {
  assert.match(mcpSrc, /name:\s*'orbit_get_review_detail'/);
  assert.match(mcpSrc, /promptNumber:\s*\{\s*type:\s*\['string',\s*'number'\]/);
  assert.match(mcpSrc, /if \(name === 'orbit_get_review_detail'\)/);
  assert.match(mcpSrc, /const db = getQueueDb\(\);/);

  assert.match(mcpSrc, /function _getReviewDetail\(\{ projectSlug, promptNumber \}, \{ diffOffset/);
  assert.match(mcpSrc, /review_verdict/);
  assert.match(mcpSrc, /findings: review\.findings/);
  assert.match(mcpSrc, /patches: review\.patches/);
  assert.match(mcpSrc, /usedFallback: _reviewUsedFallback/);
  assert.match(mcpSrc, /status: 'not_reviewed'/);
  assert.doesNotMatch(mcpSrc, /orbit_get_review_detail[\s\S]{0,400}spawn(?:Sync)?/);
});

test('review detail usage lookup returns nearby apollo_review token rows', () => {
  assert.match(mcpSrc, /const REVIEW_USAGE_PROXIMITY_MS = 60 \* 60 \* 1000/);
  assert.match(mcpSrc, /function _queueReviewSessionId\(projectSlug, queueRowId\)/);
  assert.match(mcpSrc, /session_id = \?/);
  assert.match(mcpSrc, /task_id = \?/);
  assert.match(mcpSrc, /lower\(call_type\) = 'apollo_review'/);
  assert.match(mcpSrc, /ABS\(ts - \?\) <= \?/);
  assert.match(mcpSrc, /input_tokens: row\.prompt_tokens/);
  assert.match(mcpSrc, /output_tokens: row\.completion_tokens/);
  assert.match(mcpSrc, /cost: row\.cost_usd \?\? row\.imputed_usd/);
  assert.match(mcpSrc, /timestamp: row\.ts/);
  assert.match(mcpSrc, /_getReviewUsageRows\(db, row\.project, reviewTimestampMs, \{ queueRowId: row\.id \}\)/);
  assert.match(serverSrc, /sessionId,\n\s+billingSource: resolveApiUsageBillingSource\(\{ provider: 'google'/);
  assert.match(serverSrc, /sessionId,\n\s+billingSource: resolveApiUsageBillingSource\(\{ provider: 'openai'/);
  assert.match(serverSrc, /sessionId,\n\s+billingSource: resolveApiUsageBillingSource\(\{ provider: 'anthropic'/);
  assert.match(flowSrc, /const reviewSessionId = project && promptId != null \? `\$\{project\}--q\$\{promptId\}` : null;/);
  assert.match(flowSrc, /sessionId: reviewSessionId/);
});
