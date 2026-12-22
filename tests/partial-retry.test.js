import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSourceContains } from './helpers/assert-source-contains.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf8');
const policySrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
const dashboardSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
const queueRoutesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf8');

test('pipeline cards expose Retry for failed, launch-failed, guard-blocked, and partial rows only', () => {
  // #7296 (1b1efb3a3) deleted the per-surface _rpIsRetryableTerminalStatus helper and
  // made the shared action policy the single retry authority: the card asks
  // _rpActionPolicy('retry', item).allowed, and the policy owns the status set. The
  // guarantee is unchanged — these statuses stay retryable, successful terminal rows
  // do not — so the assertion follows the authority that now holds it.
  const retryStatuses = policySrc.match(/const RETRY_STATUSES = new Set\(\[([^\]]*)\]\);/);
  assert.ok(retryStatuses, 'the action policy must declare the retryable status set');
  const retryable = retryStatuses[1];

  assert.match(retryable, /'failed'/, 'failed rows remain retryable');
  assert.match(retryable, /'failed_setup'/, 'setup launch failures are retryable');
  assert.match(retryable, /'launch_failed'/, 'registered launch failures are retryable');
  assert.match(retryable, /'guard_dead'/, 'safety-guard refusals are retryable after the guard is restored');
  assert.match(retryable, /'partial'/, 'partial rows are retryable');
  assert.doesNotMatch(retryable, /'(completed|done|shipped)'/, 'successful terminal rows must not be retryable');

  assertSourceContains(policySrc, /if \(name === 'retry'\)[\s\S]*RETRY_STATUSES\.has\(status\)/, 'the retry action must consult the retryable status set');
  assertSourceContains(pipelineSrc, /_rpActionPolicy\('retry', item\)\.allowed[\s\S]*rpPipelineRetryFailedPrompt/, 'retry button must use the existing failed retry path');
  // #7296 replaced the `isCompleted || failed_setup || launch_failed` rendering
  // condition with named terminal predicates; launch-failed still takes the
  // failed-terminal card treatment, kept distinct from partial and done.
  assertSourceContains(pipelineSrc, /const _isFailedTerminal = \['failed', 'failed_setup', 'launch_failed', 'guard_dead'\]\.includes\(String\(item\.status \|\| ''\)\.toLowerCase\(\)\)/, 'launch-failed cards must take the failed-terminal card treatment');
  assertSourceContains(pipelineSrc, /_isPartialTerminal \? 'var\(--rp-state-partial\)' : _isFailedTerminal \? 'var\(--rp-state-failed\)' : _isDoneSuccess \? 'var\(--rp-state-done\)'/, 'terminal cards must keep distinct partial, failed and done treatments');
  assertSourceContains(pipelineSrc, /const _canReplayTerminal = !_coordinatorSpawnerId && item\.queueRowId[\s\S]*_rpActionPolicy\('retry', item\)\.allowed/, 'true failed/partial/plain-superseded history cards keep replay available while coordinator spawners do not');
  assert.doesNotMatch(pipelineSrc, /const _canReplayTerminal =[\s\S]{0,180}item\.status === 'completed'/, 'projection-normalized shipped cards must not expose replay');
});

test('project queue cards expose Retry for failed, launch-failed, and partial rows, not completed rows', () => {
  assertSourceContains(dashboardSrc, /const isRetryableTerminal = \(isFailed \|\| isLaunchFailed \|\| isPartial\) && _pdQueueAllowsRetry\(r\);/, 'legacy queue row renderer must mark launch-failed and partial retryable with failed');
  assertSourceContains(dashboardSrc, /status === 'failed_setup' \|\| status === 'launch_failed'/, 'legacy queue row renderer must classify launch-failed rows');
  assertSourceContains(dashboardSrc, /status === 'failed' \|\| status === 'partial'[\s\S]*pdQueueRequeueItem/, 'lane card renderer must show Retry for partial rows');
  assertSourceContains(dashboardSrc, /status === 'failed' \|\| status === 'partial'[\s\S]*pw-queue-failure-strip/, 'attention strip must include partial rows');
  assert.doesNotMatch(dashboardSrc, /status === 'completed'[\s\S]{0,160}pdQueueRequeueItem/, 'completed queue rows must not gain Retry');
});

test('retry and requeue have distinct server-enforced identity contracts', () => {
  assertSourceContains(queueRoutesSrc, /classifyRetryIdentity\(/, 'routes re-derive identity from durable evidence');
  assertSourceContains(queueRoutesSrc, /decideRetryRoute\(\{ route: 'retry'/, 'retry is routed through the same-row contract');
  assertSourceContains(queueRoutesSrc, /queueRetrySameRowNoWork/, 'retry resumes the exact row only');
  assertSourceContains(queueRoutesSrc, /attemptIdentity: 'assigned_on_dispatch'/, 'the next dispatch owns the new launch-attempt identity');
  assertSourceContains(queueRoutesSrc, /decideRetryRoute\(\{ route: 'requeue'/, 'requeue uses the possible-work supersession contract');
  assertSourceContains(queueRoutesSrc, /supersedeDisposition/, 'possible-work requeue routes through the durable disposition coordinator');
  assert.doesNotMatch(queueRoutesSrc, /queueRequeue\(Number\(id\)\)|queueRequeue\(id\)/, 'retry and requeue routes no longer call legacy supersession directly');
});

test('historical supersede lineage remains readable while HTTP retry no longer creates it', () => {
  const queueSrc = readFileSync(path.join(projectRoot, 'src/queue.js'), 'utf8');
  const retryIdentitySrc = readFileSync(path.join(projectRoot, 'src/retry-identity.js'), 'utf8');
  const mobileApiSrc = readFileSync(path.join(projectRoot, 'orbit-mobile/src/services/api.ts'), 'utf8');
  const mobilePipelineSrc = readFileSync(path.join(projectRoot, 'orbit-mobile/src/components/Pipeline.tsx'), 'utf8');
  assertSourceContains(queueSrc, /parent_queue_row_id = \?/);
  assertSourceContains(queueSrc, /retrySuperseded/);
  assertSourceContains(queueSrc, /restoreRetrySupersededParent/);
  assertSourceContains(retryIdentitySrc, /RESOURCE_DISPOSITION_UNAVAILABLE/);
  assertSourceContains(retryIdentitySrc, /decision\.action === 'supersede_disposition'/);
  assertSourceContains(mobileApiSrc, /retryLineage/);
  assertSourceContains(mobileApiSrc, /retrySuperseded/);
  assertSourceContains(mobilePipelineSrc, /Superseded — retried as/);
  assertSourceContains(mobilePipelineSrc, /if \(filter === 'errors'\)/);
});
