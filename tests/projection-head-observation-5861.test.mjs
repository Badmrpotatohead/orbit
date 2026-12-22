import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { projectionHeadNeedsRebuild } from '../src/projection-head-observation.js';

test('HEAD observation schedules external commits once without projection Git ownership', () => {
  const observedHeads = new Map([['orbit', 'before-change']]);
  const scheduledHeads = new Map();

  assert.equal(projectionHeadNeedsRebuild({
    slug: 'orbit', head: 'external-commit', observedHeads, scheduledHeads,
  }), true);
  scheduledHeads.set('orbit', 'external-commit');
  assert.equal(projectionHeadNeedsRebuild({
    slug: 'orbit', head: 'external-commit', observedHeads, scheduledHeads,
  }), false);
  observedHeads.set('orbit', 'external-commit');
  scheduledHeads.delete('orbit');
  assert.equal(projectionHeadNeedsRebuild({
    slug: 'orbit', head: 'external-commit', observedHeads, scheduledHeads,
  }), false);
});

test('projection modules have no markdown commit, push, regeneration, or watcher-suppression path', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const runtime = await readFile(new URL('../src/completion-projection-delta-runtime.js', import.meta.url), 'utf8');
  const worker = await readFile(new URL('../src/completion-projection-delta-worker.js', import.meta.url), 'utf8');
  const projectionClient = await readFile(new URL('../src/completion-projection-worker-client.js', import.meta.url), 'utf8');

  // #6991 moved the missing writer to a post-integration worker; #5861 still
  // forbids every projection runtime/worker/client from owning markdown or Git.
  assert.doesNotMatch(server, /commitReconciledCompletionMarkdown/);
  assert.doesNotMatch(server, /commitProjectionMarkdownAndObserve/);
  assert.doesNotMatch(server, /projection markdown auto-commit|reconcile auto-push/);
  assert.doesNotMatch(server, /completion-projection markdown regen|completion-projection source-tagged output/);
  assert.doesNotMatch(runtime, /beforeCanonicalWrite|afterCanonicalWrite|writeMarkdown/);
  assert.doesNotMatch(worker, /regenerateCompletionMarkdown|writeMarkdown/);
  assert.doesNotMatch(projectionClient, /regenerateCompletionMarkdown|runWorker\(['"]markdown['"]/);
});
