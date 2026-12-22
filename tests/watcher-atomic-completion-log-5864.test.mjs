import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startWatcher } from '../src/watcher.js';

test('PROMPT #5864 delivers an atomic completion-log replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-watch-5864-'));
  const contextDir = join(root, 'context');
  const completionLog = join(root, 'COMPLETION_LOG.md');
  const atomicSibling = `${completionLog}.orbit-operation-fixture`;
  let watcher;
  try {
    await mkdir(contextDir);
    await writeFile(completionLog, '# Initial\n');
    const observed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('atomic watcher delivery timed out')), 8_000);
      watcher = startWatcher({
        fixture: {
          path: root,
          completion_log: 'COMPLETION_LOG.md',
          context_dir: 'context',
        },
      }, (slug, details) => {
        clearTimeout(timer);
        resolve({ slug, details });
      });
    });
    watcher = await watcher;
    await new Promise((resolve) => watcher.once('ready', resolve));
    await writeFile(atomicSibling, '# Replaced\n');
    await rename(atomicSibling, completionLog);
    const delivered = await observed;
    assert.equal(delivered.slug, 'fixture');
    assert.equal(delivered.details.changedPath, completionLog);
    assert.match(delivered.details.displayPath, /^orbit-watch-5864-.+\/COMPLETION_LOG\.md$/);
    assert.equal(delivered.details.event, 'change');
  } finally {
    await watcher?.close?.();
    await rm(root, { recursive: true, force: true });
  }
});
