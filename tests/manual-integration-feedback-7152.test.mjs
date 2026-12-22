import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { summarizeManualIntegrationPushFailure } from '../src/manual-integration-feedback.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const queueAllSource = readFileSync(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');

function routeBody() {
  const start = serverSource.indexOf("app.post('/api/queue/:id/integrate'");
  const end = serverSource.indexOf("app.get('/api/queue/:id/integration-conflict'", start);
  assert.ok(start >= 0 && end > start, 'manual integration route must exist');
  return serverSource.slice(start, end);
}

function integrationHandlerBody() {
  const start = pipelineSource.indexOf('async function rpPipelineIntegratePendingWork');
  const end = pipelineSource.indexOf('function _rpScheduleOutcomeReviewPoll', start);
  assert.ok(start >= 0 && end > start, 'manual integration handler must exist');
  return pipelineSource.slice(start, end);
}

test('mocked pre-push failure names the gate and preserves the first useful line', () => {
  const failure = summarizeManualIntegrationPushFailure({
    category: 'hook-refused',
    fullStderr: [
      '[pre-push] MCP tool-effect coverage gate... FAILED',
      'Push blocked: MCP tool-effect coverage reported missing effects for the route.',
    ].join('\n'),
  });
  assert.equal(failure.gateName, 'MCP tool-effect coverage gate');
  assert.equal(failure.detail, 'Push blocked: MCP tool-effect coverage reported missing effects for the route.');
  assert.equal(failure.message, 'Added to master locally; push blocked by MCP tool-effect coverage gate: Push blocked: MCP tool-effect coverage reported missing effects for the route.');
});

test('manual integration returns a non-2xx push failure and records the actionable reason', () => {
  const route = routeBody();
  assert.match(route, /const pushFailure = pushRequired && !pushed/);
  assert.match(route, /_isoRecordIntegrationPush\([\s\S]*?error: pushFailure\?\.message/);
  assert.match(route, /if \(pushFailure\)[\s\S]*?res\.status\(502\)\.json/);
  assert.match(route, /integrationSucceeded: true/);
  assert.match(route, /pushGate: pushFailure\.gateName/);
  assert.match(route, /pushDetail: pushFailure\.detail/);
});

test('manual integration keeps the full-success response on the 2xx path', () => {
  const route = routeBody();
  assert.match(route, /if \(pushFailure\)[\s\S]*?return res\.status\(502\)/);
  assert.match(route, /return res\.json\(\{ ok: true, id, status: 'completed', integratedCommit: integrationCommit \}\)/);
});

test('queue refresh projects the persisted push failure onto the Pipeline item', () => {
  assert.match(queueAllSource, /integrationPushState: row\.integration_push_state \|\| null,[\s\S]*pushError: row\.push_error \|\| null/);
});

test('manual integration UI owns busy state, polls optimistic timeouts, and restores on failure', () => {
  const handler = integrationHandlerBody();
  assert.match(handler, /_rpPipelineSetIntegrationBusy\(queueRowId, true\)/);
  assert.match(pipelineSource, /Adding\.\.\./);
  assert.match(handler, /err\?\.message === RP_MUTATION_TIMEOUT_MESSAGE/);
  assert.match(handler, /_rpPipelinePollIntegration\(queueRowId, project\)/);
  assert.match(handler, /_rpPipelineFinishIntegration\(queueRowId, project, \{\n\s+success: false/);
  assert.match(handler, /err\?\.body\?\.error \|\| err\?\.message/);
  assert.match(pipelineSource, /persistent: true,[\s\S]*onclick: `openCompletionAgentLog/);
  assert.match(pipelineSource, /disabled aria-busy="true"/);
});
