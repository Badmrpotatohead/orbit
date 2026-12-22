import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const mobileSource = fs.readFileSync(path.join(root, 'orbit-mobile/src/components/Pipeline.tsx'), 'utf8');

test('PROMPT #7203 returns the same queue row to Launchpad with normal controls', () => {
  assert.match(pipelineSource, /unqueue: hasQueueRow && \['pending', 'queued', 'waiting', 'retrying'\]/);
  assert.doesNotMatch(pipelineSource, /unqueue: hasQueueRow && \[[^\]]*pending_approval/);
  assert.match(pipelineSource, /Unqueued · was approved/);
  assert.match(dashboardSource, /Unqueued · was approved/);
  assert.match(mobileSource, /Unqueued · was approved/);
});

test('PROMPT #7203 keeps the exact confirmation copy on desktop and mobile', () => {
  const copy = 'This puts the prompt back in Launchpad as if it had not been approved. Its number and content are unchanged.';
  assert.match(pipelineSource, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(dashboardSource, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(mobileSource, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('PROMPT #7203 removes synthetic draft identities and draft polling', () => {
  assert.doesNotMatch(pipelineSource, /\/queue\/unqueued-drafts|isUnqueuedDraft|unqueuedDraftId/);
  assert.doesNotMatch(dashboardSource, /\/queue\/unqueued-drafts/);
});
