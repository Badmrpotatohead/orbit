import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-publication-contract-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('queue assignment persists explicit publication intent as typed metadata', () => {
  const id = queue.enqueue(
    `project-${randomUUID()}`,
    '[Fixture] Prompt #2 — publish\ncomplexity: low\n\nRun `git push origin HEAD:main` after verification.',
  );
  const row = queue.getDb().prepare('SELECT metadata FROM prompts WHERE id = ?').get(id);
  const metadata = JSON.parse(row.metadata);

  assert.deepEqual(metadata.publicationIntent, {
    requirement: 'remote-canonical',
    remote: 'origin',
    branch: 'main',
    source: 'prompt-explicit-push',
  });
});
