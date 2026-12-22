import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORBIT_SANDBOX = '1';

const root = join(tmpdir(), `orbit-completion-writer-${Date.now()}-${Math.random().toString(16).slice(2)}`);
const projectDir = join(root, 'fake-project');
mkdirSync(projectDir, { recursive: true });
writeFileSync(join(projectDir, 'COMPLETION_LOG.md'), '# Completion Log - Fake Project\n\n---\n', 'utf8');

let app;

try {
  const [{ createApp }, { orbitLog }] = await Promise.all([
    import('../src/server.js'),
    import('../src/paths.js'),
  ]);

  const beforeLog = existsSync(orbitLog) ? readFileSync(orbitLog, 'utf8') : '';
  app = (await createApp({
    projects: {
      fake: {
        display_name: 'Fake Project',
        path: projectDir,
        completion_log: 'COMPLETION_LOG.md',
      },
    },
    settings: { qaEnabled: false, testMode: true },
    modelTiers: {},
  }));

  const promptContent = `[Fake] Prompt #1594 - Mismatched title
complexity: medium

This prompt intentionally has the wrong title number.`;

  app._autoAppendCompletionEntryForTests(
    'fake',
    promptContent,
    'completed',
    'Regression test durable prompt number.',
    'test',
    'test-model',
    9876,
    { promptNumber: '1235' },
  );

  const completionLog = readFileSync(join(projectDir, 'COMPLETION_LOG.md'), 'utf8');
  assert.match(completionLog, /^## PROMPT #1235\b/m);
  assert.match(completionLog, /\*\*Queue Row ID:\*\* q9876/);
  assert.doesNotMatch(completionLog, /^## PROMPT #1594\b/m);

  const afterLog = existsSync(orbitLog) ? readFileSync(orbitLog, 'utf8') : '';
  const newLog = afterLog.slice(beforeLog.length);
  assert.match(newLog, /\[completion-log\] MISMATCH slug=fake queueRowId=9876 durable=1235 parsed=1594/);

  const beforeMatchingLog = afterLog;
  app._autoAppendCompletionEntryForTests(
    'fake',
    `[Fake] Prompt #1236 - Matching title
complexity: medium

This prompt has the same durable and parsed number.`,
    'completed',
    'Regression test matching prompt number.',
    'test',
    'test-model',
    9877,
    { promptNumber: '1236' },
  );

  const matchingCompletionLog = readFileSync(join(projectDir, 'COMPLETION_LOG.md'), 'utf8');
  assert.match(matchingCompletionLog, /^## PROMPT #1236\b/m);
  const matchingLogSegment = (existsSync(orbitLog) ? readFileSync(orbitLog, 'utf8') : '').slice(beforeMatchingLog.length);
  assert.doesNotMatch(matchingLogSegment, /\[completion-log\] MISMATCH/);

  console.log('completion writer durable-number regression passed');
} finally {
  try { app?._shutdownMemtraceProxy?.(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true });
  process.exitCode = process.exitCode || 0;
  setTimeout(() => process.exit(process.exitCode), 0).unref?.();
}
