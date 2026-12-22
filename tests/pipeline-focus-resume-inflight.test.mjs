import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const focusSource = await readFile(new URL('../src/modules/focus-resume-performance.js', import.meta.url), 'utf8');
const pipelineSource = await readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function loadFocusApi() {
  const context = { module: { exports: {} }, exports: {}, console, Promise, Set, Map };
  context.globalThis = context;
  vm.runInNewContext(focusSource, context, { filename: 'focus-resume-performance.js' });
  return context.module.exports;
}

function extractFunction(name, nextName) {
  const start = pipelineSource.indexOf(`function ${name}(`);
  const end = pipelineSource.indexOf(`function ${nextName}(`, start + 1);
  assert.ok(start >= 0 && end > start, `unable to extract ${name}`);
  return pipelineSource.slice(start, end);
}

function loadPipelineWait(controller) {
  const context = {
    _rpFocusResumePerformance: controller,
    _rpNormalizeMutationOptions: (options) => options && typeof options === 'object' ? options : {},
    _rpNormalizeViewportReason: (reason) => String(reason || 'unknown'),
    Promise,
  };
  vm.runInNewContext(
    `${extractFunction('_rpWaitForPipelineFocusPaint', '_rpPipelineTask')}\nthis.waitForFocusPaint = _rpWaitForPipelineFocusPaint;`,
    context,
    { filename: 'pipeline-focus-wait.js' },
  );
  return context.waitForFocusPaint;
}

function createHarness() {
  const frames = [];
  const tasks = [];
  const api = loadFocusApi();
  const controller = api.createController({
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    scheduleTask: (callback) => tasks.push(callback),
  });
  return { controller, frames, tasks, waitForFocusPaint: loadPipelineWait(controller) };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

test('passive refresh admitted before focus cannot commit until two-frame paint and loses no work', async () => {
  const { controller, frames, tasks, waitForFocusPaint } = createHarness();
  let finishFetch;
  const fetched = new Promise((resolve) => { finishFetch = resolve; });
  const commits = [];

  const refresh = (async () => {
    await fetched;
    const focusWait = waitForFocusPaint('pipeline-refresh-inflight-commit', {
      reason: 'poll',
      mutationId: 'admitted-before-focus',
    });
    if (focusWait) await focusWait;
    commits.push('snapshot-committed');
  })();

  controller.receive({ id: 'native-focus-after-admission' });
  finishFetch();
  await flushMicrotasks();
  assert.deepEqual(commits, []);

  frames.shift()();
  await flushMicrotasks();
  assert.deepEqual(commits, []);

  frames.shift()();
  await flushMicrotasks();
  assert.deepEqual(commits, []);
  assert.equal(tasks.length, 1);

  tasks.shift()();
  await refresh;
  assert.deepEqual(commits, ['snapshot-committed']);
});

test('a second focus cycle before continuation delivery extends the barrier', async () => {
  const { controller, frames, tasks, waitForFocusPaint } = createHarness();
  let committed = false;

  controller.receive({ id: 'native-focus-one' });
  const continuation = (async () => {
    const focusWait = waitForFocusPaint('pipeline-reconcile-inflight-frame', { reason: 'sse' });
    if (focusWait) await focusWait;
    committed = true;
  })();

  frames.shift()();
  frames.shift()();
  assert.equal(tasks.length, 1);
  controller.receive({ id: 'native-focus-two' });
  tasks.shift()();
  await flushMicrotasks();
  assert.equal(committed, false);

  frames.shift()();
  frames.shift()();
  tasks.shift()();
  await continuation;
  assert.equal(committed, true);
});

test('foreground user refresh bypasses an active passive-work barrier', () => {
  const { controller, waitForFocusPaint } = createHarness();
  controller.receive({ id: 'native-focus-user-action' });

  assert.equal(waitForFocusPaint('pipeline-refresh-inflight-commit', {
    reason: 'user-refresh',
    userInitiated: true,
  }), null);
});
