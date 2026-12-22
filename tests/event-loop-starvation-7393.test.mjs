import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  createEventLoopHoldProbe,
  createLaunchStageDeadlineController,
  LaunchStageTimeoutError,
  PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  PRE_REGISTRATION_STAGES,
} from '../src/launch-stage-deadline.js';
import { captureOrbitWrittenContent } from '../src/tree-debt-observation.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('#7393 orbit_written_content is a named pre-registration stage with an enforced budget', () => {
  assert.equal(PRE_REGISTRATION_STAGES.includes('orbit_written_content'), true);
  assert.equal(PRE_REGISTRATION_STAGE_TIMEOUT_MS.orbit_written_content, 30_000);
  assert.ok(
    PRE_REGISTRATION_STAGE_TIMEOUT_MS.orbit_written_content
      < PRE_REGISTRATION_STAGE_TIMEOUT_MS.repository_snapshot,
    'this prompt must not raise any existing deadline; the new stage reuses the 30s default',
  );
});

test('#7393 launch wrap arms a real deadline rather than deadline:false', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const match = source.match(/await _runLaunchStage\(\s*'orbit_written_content'[\s\S]{0,500}/);
  assert.ok(match, 'captureOrbitWrittenContent must run inside orbit_written_content');
  assert.match(match[0], /captureOrbitWrittenContent\(_executionRoot/);
  assert.doesNotMatch(match[0], /deadline:\s*false/);
});

test('#7393 orbit_written_content deadline fires while the walk is still in flight', async () => {
  const persisted = [];
  const timedOut = [];
  let resolveLate;
  const lateOperation = new Promise(resolve => { resolveLate = resolve; });
  const controller = createLaunchStageDeadlineController({
    rowId: 7393,
    launchAttemptId: 'orbit-written-deadline',
    stageTimeouts: { orbit_written_content: 20 },
    loadFactor: 1,
    persistStage: value => {
      persisted.push(value);
      return { changed: true };
    },
    persistTimeout: value => {
      timedOut.push(value);
      return { changed: true };
    },
  });

  const outcomePromise = controller.run('orbit_written_content', () => lateOperation)
    .then(() => null, error => error);

  await sleep(45);
  assert.equal(controller.deadlineFired, true);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].stage, 'orbit_written_content');
  assert.equal(typeof persisted[0].timeoutMs, 'number');
  assert.ok(persisted[0].timeoutMs > 0, 'the stage must persist an enforced budget, not timeoutMs: null');
  assert.equal(timedOut.length, 1);

  resolveLate('late success');
  const outcome = await outcomePromise;
  assert.equal(outcome instanceof LaunchStageTimeoutError, true);
  assert.equal(outcome.stage, 'orbit_written_content');
  assert.equal(outcome.operationResult, 'late success');
  controller.complete();
});

test('#7393 async capture skips scratch run artifacts and still hashes declared files', async () => {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'orbit-written-7393-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), 'Orbit generated rules\n', 'utf8');
    mkdirSync(join(root, '.orbit', 'runs'), { recursive: true });
    mkdirSync(join(root, '.orbit', 'tmp'), { recursive: true });
    writeFileSync(join(root, '.orbit', 'runs', 'huge.log'), 'x'.repeat(256 * 1024), 'utf8');
    writeFileSync(join(root, '.orbit', 'tmp', 'scratch.bin'), 'y'.repeat(256 * 1024), 'utf8');
    writeFileSync(join(root, '.orbit', 'owned.json'), '{"ok":true}\n', 'utf8');
    const captured = await captureOrbitWrittenContent(root);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'AGENTS.md'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, '.orbit/owned.json'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, '.orbit/runs/huge.log'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, '.orbit/tmp/scratch.bin'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7393 config cache hits no longer re-parse a JSON string', () => {
  const source = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  assert.match(source, /function _deepFreezeConfigSnapshot\(/);
  assert.match(source, /export function peekConfig\(/);
  assert.match(source, /return _configCache\.value/);
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.match(queueSource, /readProjectDispatchPolicy\(projectSlug, peekConfig\(\)\)/);
});

test('#7393 slow capture keeps the loop turning until its stage deadline aborts it', async () => {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'orbit-written-timeout-7393-'));
  try {
    mkdirSync(join(root, '.orbit'), { recursive: true });
    writeFileSync(join(root, '.orbit', 'slow-payload.bin'), Buffer.alloc(32 * 1024 * 1024, 9));
    const abortController = new AbortController();
    let loopTurns = 0;
    const turnTimer = setInterval(() => { loopTurns += 1; }, 1);
    const controller = createLaunchStageDeadlineController({
      rowId: 7393,
      launchAttemptId: 'orbit-written-real-walk-deadline',
      stageTimeouts: { orbit_written_content: 5 },
      loadFactor: 1,
      persistStage: () => ({ changed: true }),
      persistTimeout: () => ({ changed: true }),
      onTimeout: () => abortController.abort(),
    });

    const outcome = await controller.run(
      'orbit_written_content',
      () => captureOrbitWrittenContent(root, { signal: abortController.signal }),
    ).then(() => null, error => error);
    clearInterval(turnTimer);
    assert.equal(outcome instanceof LaunchStageTimeoutError, true);
    assert.equal(controller.deadlineFired, true);
    assert.ok(loopTurns > 0, `event loop did not turn before abort (turns=${loopTurns})`);
    assert.equal(outcome.operationError?.name, 'AbortError');
    controller.complete();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7393 async capture yields so hashing a large declared file does not pin the loop', async () => {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'orbit-written-hold-7393-'));
  try {
    mkdirSync(join(root, '.orbit'), { recursive: true });
    writeFileSync(join(root, '.orbit', 'payload.bin'), Buffer.alloc(4 * 1024 * 1024, 7));
    const probe = createEventLoopHoldProbe({ intervalMs: 5 });
    const started = performance.now();
    await captureOrbitWrittenContent(root);
    const elapsedMs = performance.now() - started;
    const holdMs = probe.stop();
    assert.ok(elapsedMs > 0);
    assert.ok(
      holdMs < Math.max(80, elapsedMs * 0.5),
      `async capture held the loop ${holdMs}ms across ${elapsedMs.toFixed(1)}ms of hashing`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
