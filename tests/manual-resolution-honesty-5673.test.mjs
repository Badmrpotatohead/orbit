import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('#5673 manual resolution verifies first and closes honestly when no commit is attributable', () => {
  assert.match(server, /await _verifyReportedCommitDirectlyForPrompt/);
  assert.match(server, /await _projectionShippedCommitForPrompt/);
  assert.match(server, /isVerifiedShip \? 'shipped' : 'evidence_incomplete'/);
  assert.match(server, /MANUALLY_CLOSED_UNVERIFIED/);
  assert.doesNotMatch(server, /queueSetVerdict\(id, 'shipped', \{\s*source: 'manual'/);
});

test('#5673 stores actor separately from resolution provenance and persists verified manual commits', () => {
  assert.match(server, /actor,\s*resolutionProvenance,/);
  assert.match(server, /dashboard_manual_click/);
  assert.match(server, /mcp_api_call/);
  assert.match(server, /automated_git_remediation/);
  assert.match(queue, /canonicalSource === 'agent_report' \|\| canonicalSource === 'manual'/);
  assert.match(queue, /manuallyVerifiedCommit/);
});

test('#5673 dashboard does not render an unverified manual closure as shipped', () => {
  assert.match(pipeline, /X-Orbit-Resolution-Provenance': 'dashboard_manual_click'/);
  assert.match(pipeline, /Manually closed as unverified/);
  assert.match(dashboard, /Manually closed — unverified/);
  assert.match(dashboard, /This is not a shipped verdict/);
});
