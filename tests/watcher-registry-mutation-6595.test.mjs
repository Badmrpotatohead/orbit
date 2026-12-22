import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startWatcher } from '../src/watcher.js';

test('PROMPT #6595 keeps completion-log projection events safe after registry mutation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-watch-registry-'));
  const completionLog = join(root, 'COMPLETION_LOG.md');
  const archiveLog = join(root, 'COMPLETION_LOG.archive.md');
  await writeFile(completionLog, '# Initial\n', 'utf8');

  const projects = {
    fixture: {
      path: root,
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
    },
  };
  const deliveries = [];
  let resolveFirstDelivery;
  const firstDelivery = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('projection watcher delivery timed out')), 8_000);
    resolveFirstDelivery = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const watcher = await startWatcher(projects, (slug, details) => {
    deliveries.push({ slug, details });
    if (deliveries.length === 1) resolveFirstDelivery();
  });
  t.after(async () => {
    await watcher?.close?.();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => watcher.once('ready', resolve));

  // The server's live registry can be rebuilt while events from this watcher
  // are still pending. The watcher must continue using its startup record.
  delete projects.fixture;
  await writeFile(archiveLog, '# Archive\n', 'utf8');
  await appendFile(archiveLog, 'first duplicate\n', 'utf8');
  await appendFile(archiveLog, 'second duplicate\n', 'utf8');

  await assert.doesNotReject(firstDelivery);

  // Wait beyond the debounce window so duplicate native/chokidar events have a
  // chance to surface; they must coalesce into one harmless rebuild request.
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].slug, 'fixture');
  assert.equal(deliveries[0].details.changedPath, archiveLog);
  assert.equal(deliveries[0].details.source, 'project-watcher');
});
