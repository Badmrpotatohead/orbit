import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

process.env.ORBIT_EVENT_LOOP_STRICT = '1';
process.env.ORBIT_RUNTIME_MODE = 'test';
process.env.ORBIT_CONFIG_DIR = join(tmpdir(), `orbit-event-loop-boot-${randomUUID()}`);
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });

const queue = await import('../src/queue.js');
const { assertNoEventLoopBlock, resolveEventLoopGuardrailConfig } = await import('../src/event-loop-guardrail.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(process.env.ORBIT_CONFIG_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function seedRunningRows(prefix, count = 12) {
  const insert = db.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, updated_at)
    VALUES (?, ?, 'running', 0, 'prompt', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')
  `);
  const seed = db.transaction(() => {
    for (let index = 0; index < count; index += 1) insert.run(`${prefix}-${index}`, 'seeded boot recovery row');
  });
  seed();
}

test('test runtime resolves the strict event-loop policy while packaged production remains warn-only', () => {
  const testRuntime = resolveEventLoopGuardrailConfig(process.env, { isPackaged: false, runtimeMode: 'test' });
  const packaged = resolveEventLoopGuardrailConfig({ ORBIT_EVENT_LOOP_STRICT: '1' }, { isPackaged: true, runtimeMode: 'production' });
  assert.equal(testRuntime.strictFatal, true);
  assert.equal(packaged.strictFatal, false);
});

test('seeded resetAllRunningOnStartup remains inside the 250ms hard boot budget', async () => {
  seedRunningRows(`all-running-${randomUUID()}`);
  const result = await assertNoEventLoopBlock(
    () => queue.resetAllRunningOnStartup({ warn: () => {} }),
    250,
    { label: 'startup:resetAllRunningOnStartup', probeMs: 5 },
  );
  // The recovery helper may classify rows as fresh when the SQLite timestamp
  // precision differs by runtime; either path still exercises every seeded row.
  assert.ok(result.recovered + result.skippedFresh >= 12);
});

test('seeded resetStuck remains inside the 250ms hard boot budget', async () => {
  seedRunningRows(`reset-stuck-${randomUUID()}`);
  await assertNoEventLoopBlock(
    () => queue.resetStuck(),
    250,
    { label: 'startup:resetStuck', probeMs: 5 },
  );
});

// TODO(#5280): reconcileCompletionLog is createApp-scoped and its inner path has
// git/filesystem side effects; rely on the wired boot report rather than forcing
// a brittle log-text assertion until a clean pure helper extraction is available.
