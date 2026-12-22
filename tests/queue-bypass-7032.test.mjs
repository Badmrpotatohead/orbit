import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('#7032 keeps bypass inside the shared atomic claim and preserves pause barriers for normal dispatch', () => {
  const queue = read('src/queue.js');
  assert.match(queue, /bypassPaused = false/);
  assert.match(queue, /bypassRequested = bypassPaused === true && source === 'queue-bypass'/);
  assert.match(queue, /projectPauseBefore\?\.systemPaused !== true/);
  assert.match(queue, /queue_dispatch_control/);
  assert.match(queue, /queue_bypass_audit/);
  assert.match(queue, /recordQueueBypassAudit/);
  assert.match(queue, /SET status = 'launching'/);
});

test('#7032 exposes a localhost-or-token API that targets only the selected row', () => {
  const route = read('src/routes/queue.js');
  const start = route.indexOf("app.post('/api/queue/:id/bypass'");
  assert.notEqual(start, -1);
  const body = route.slice(start, route.indexOf("app.post('/api/queue/:id/override-parallel-guard'", start));
  assert.match(body, /requireLocalhostOrToken/);
  assert.match(body, /queueGetManualPauseState\(\)/);
  assert.match(body, /queueGetProjectPauseState\(entry\.project\)/);
  assert.match(body, /projectPause\.systemPaused === true/);
  assert.match(body, /spawnClaudeCode\(entry\.project, 'queue-bypass', id, \{ nativeOperationId \}\)/);
  assert.match(body, /no_lane_available/);
  assert.match(body, /recordQueueBypassAudit/);
});

test('#7032 shows the Pipeline button only from authoritative paused status and supplies MCP parity', () => {
  const pipeline = read('src/modules/pipeline.js');
  const mcp = read('src/mcp-tools/queue.js');
  const server = read('src/mcp-server.js');
  assert.match(pipeline, /function _rpQueueBypassAvailable/);
  assert.match(pipeline, /queueBypassAvailable === true/);
  assert.match(pipeline, />\$\{busy \? 'Bypassing…' : 'Bypass'\}<\/button>/);
  assert.match(pipeline, /requestNative\(\{ action: 'bypass', project, rowIds: \[Number\(queueRowId\)\] \}\)/);
  assert.match(mcp, /orbit_bypass_queue_prompt/);
  assert.match(mcp, /spawnClaudeCode\(args\.project, 'queue-bypass', id\)/);
  assert.match(server, /name: 'orbit_bypass_queue_prompt'/);
});
