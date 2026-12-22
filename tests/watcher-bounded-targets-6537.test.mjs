import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startWatcher } from '../src/watcher.js';

test('PROMPT #6537 watches only completion-log targets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-bounded-watch-'));
  const deepContext = join(root, 'context', ...Array.from({ length: 120 }, (_, i) => `deep-${i}`));
  await mkdir(deepContext, { recursive: true });
  await writeFile(join(root, 'COMPLETION_LOG.md'), '# Initial\n', 'utf8');
  await writeFile(join(deepContext, 'history.md'), 'not a projection trigger\n', 'utf8');

  const watcher = await startWatcher({
    fixture: { path: root, completion_log: 'COMPLETION_LOG.md', context_dir: 'context' },
  }, () => {});
  t.after(async () => {
    await watcher?.close?.();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => watcher.once('ready', resolve));

  const watchedDirectories = Object.keys(watcher.getWatched());
  assert.ok(watchedDirectories.length <= 3, `expected bounded watch targets, got ${watchedDirectories.length}`);
  assert.ok(!watchedDirectories.some(path => path.includes('deep-')), 'must not recursively attach context descendants');
});
