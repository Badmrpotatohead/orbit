import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const focusSource = await readFile(new URL('../src/modules/focus-resume-performance.js', import.meta.url), 'utf8');
const routerSource = await readFile(new URL('../src/modules/sse-router.js', import.meta.url), 'utf8');
const recorderSource = await readFile(new URL('../src/modules/pipeline-scroll-flight-recorder.js', import.meta.url), 'utf8');
const dashboardSource = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const floatingSource = await readFile(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const paramsStart = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let index = paramsStart; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    else if (source[index] === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) { paramsEnd = index; break; }
    }
  }
  assert.notEqual(paramsEnd, -1, `${name} has unbalanced parameters`);
  const braceStart = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail(`${name} has unbalanced braces`);
}

function loadFocusApi() {
  const context = { module: { exports: {} }, exports: {}, console, Promise, Set, Map };
  context.globalThis = context;
  vm.runInNewContext(focusSource, context, { filename: 'focus-resume-performance.js' });
  return context.module.exports;
}

function createFocusHarness() {
  const frames = [];
  const tasks = [];
  const acknowledgements = [];
  const controller = loadFocusApi().createController({
    requestFrame(callback) { frames.push(callback); return frames.length; },
    cancelFrame() {},
    scheduleTask(callback) { tasks.push(callback); },
    setTimer() { return 1; },
    clearTimer() {},
    notifyPaintReady(id) { acknowledgements.push(id); },
  });
  return { acknowledgements, controller, frames, tasks };
}

function loadTerminalFlush() {
  const context = {
    clearTimeout() {},
    TextDecoder,
    TextEncoder,
  };
  vm.runInNewContext([
    extractFunction(dashboardSource, '_pdCliUtf8ByteLength'),
    extractFunction(dashboardSource, '_pdCliNormalizeTranscriptChunk'),
    'const _PD_CLI_TRANSCRIPT_LIMIT_BYTES = 2 * 1024 * 1024;',
    "const _PD_CLI_TRANSCRIPT_TRIM_MARKER = '[Earlier transcript trimmed]\\n';",
    extractFunction(dashboardSource, '_pdCliTrimTranscriptBytes'),
    extractFunction(dashboardSource, '_pdCliFlushTranscriptRaw'),
    'this.flushTranscript = _pdCliFlushTranscriptRaw;',
  ].join('\n'), context, { filename: 'terminal-transcript-flush.js' });
  context._pdCliEntryVisible = () => true;
  return context.flushTranscript;
}

function loadSseRouter(context) {
  vm.runInNewContext(`${routerSource}\nthis.router = _sseRouter;`, context, {
    filename: 'sse-router.js',
  });
  return context.router;
}

test('first click wins over max transcript catch-up and a 40-event SSE patch burst', async () => {
  const { acknowledgements, controller, frames, tasks } = createFocusHarness();
  const order = [];
  let transcriptDomWrites = 0;
  let transcriptLayoutReads = 0;
  let pipelineDomPatches = 0;
  const maxTranscript = `\u001b[32m${'terminal-output\\n'.repeat(140_000)}\u001b[0m`;
  const transcriptContainer = {
    _text: '',
    scrollTop: 0,
    clientHeight: 600,
    get scrollHeight() { transcriptLayoutReads += 1; return this._text.length; },
    get textContent() { return this._text; },
    set textContent(value) { transcriptDomWrites += 1; this._text = value; },
  };
  const entry = {
    _plainTranscript: '',
    _plainTranscriptPending: [maxTranscript],
    _plainTranscriptPendingChars: maxTranscript.length,
    _plainTranscriptPendingTrimmed: false,
    _plainTranscriptFlushTimer: null,
    _transcriptContainer: transcriptContainer,
    _transcriptMode: true,
  };
  const flushTranscript = loadTerminalFlush();

  controller.beginRendererFocus();
  const transcriptWork = controller.deferUntilPaint('terminal-focus-resume', () => {
    order.push('terminal-catch-up');
    flushTranscript(entry);
  }, { reason: 'window-focus', bytes: 2 * 1024 * 1024 });
  assert.equal(controller.receive({ id: 'native-focus-max-load' }).action, 'coalesced');

  let mono = 0;
  const context = {
    console,
    Date,
    Map,
    Set,
    Promise,
    performance: { now: () => mono },
    requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
    cancelAnimationFrame() {},
    setTimeout(callback) { tasks.push(callback); return tasks.length; },
    clearTimeout() {},
    OrbitFocusResumePerformance: controller,
  };
  context.globalThis = context;
  const router = loadSseRouter(context);
  router.on('queue:changed', () => {
    pipelineDomPatches += 1;
    order.push('sse-patch');
  });
  for (let index = 0; index < 40; index += 1) {
    mono += 0.1;
    router._dispatch({
      type: 'queue:changed',
      project: 'orbit',
      queueRowId: index + 1,
      mutationId: `burst-${index + 1}`,
    });
  }

  order.push('first-click');
  assert.equal(transcriptDomWrites, 0, 'max transcript must not touch the DOM before first paint');
  assert.equal(pipelineDomPatches, 0, 'SSE handlers must not patch Pipeline before first paint');

  frames.shift()(); // focus frame one
  frames.shift()(); // already-scheduled SSE frame observes and joins the barrier
  assert.equal(transcriptDomWrites, 0);
  assert.equal(pipelineDomPatches, 0);
  frames.shift()(); // focus frame two releases deferred tasks
  assert.equal(transcriptDomWrites, 0, 'release schedules catch-up after paint rather than inside the paint callback');
  assert.equal(pipelineDomPatches, 0);
  assert.equal(tasks.length, 2, 'one terminal task and one bounded SSE flush own all catch-up work');

  tasks.splice(0).forEach((task) => task());
  await transcriptWork.promise;
  await Promise.resolve();

  assert.equal(order[0], 'first-click', 'the user interaction is handled before automatic catch-up');
  assert.equal(transcriptDomWrites, 1, 'the retained transcript is replaced once');
  assert.ok(transcriptLayoutReads <= 3, 'the transcript catch-up has a fixed layout-read budget');
  assert.ok(new TextEncoder().encode(entry._plainTranscript).length <= 2 * 1024 * 1024,
    'retained transcript remains inside the 2 MiB authority limit');
  assert.equal(pipelineDomPatches, 40, 'the complete capped SSE batch is preserved after paint');
  assert.deepEqual(acknowledgements, ['native-focus-max-load'],
    'only the native cycle id is acknowledged, never the provisional renderer id');
});

test('100 renderer-first Windows focus cycles never run automatic work ahead of input', async () => {
  const { controller, frames, tasks } = createFocusHarness();
  const ordering = [];
  for (let cycle = 0; cycle < 100; cycle += 1) {
    controller.beginRendererFocus();
    controller.receive({ id: `native-focus-${cycle}` });
    const terminal = controller.deferUntilPaint('terminal-focus-resume', () => ordering.push(`terminal-${cycle}`));
    const sse = controller.deferUntilPaint('sse-router-replay-flush', () => ordering.push(`sse-${cycle}`));
    ordering.push(`click-${cycle}`);

    assert.equal(frames.length, 1, `cycle ${cycle} owns one first-frame callback`);
    frames.shift()();
    assert.equal(frames.length, 1, `cycle ${cycle} owns one paint callback`);
    frames.shift()();
    assert.equal(tasks.length, 2, `cycle ${cycle} has two coalesced post-paint tasks`);
    tasks.splice(0).forEach((task) => task());
    await Promise.all([terminal.promise, sse.promise]);

    const clickIndex = ordering.indexOf(`click-${cycle}`);
    assert.ok(clickIndex < ordering.indexOf(`terminal-${cycle}`), `cycle ${cycle} terminal follows click`);
    assert.ok(clickIndex < ordering.indexOf(`sse-${cycle}`), `cycle ${cycle} SSE follows click`);
  }
});

test('a late native focus cycle cannot strand the final retained SSE mutation', async () => {
  const scheduled = [];
  let awaitingPaint = true;
  let releasedOperation = null;
  let settleDeferred;
  const settlement = new Promise(resolve => { settleDeferred = resolve; });
  const context = {
    console,
    Date,
    Map,
    Set,
    Promise,
    performance: { now: () => 100 },
    requestAnimationFrame(callback) { scheduled.push(callback); return scheduled.length; },
    cancelAnimationFrame() {},
    setTimeout(callback) { scheduled.push(callback); return scheduled.length; },
    clearTimeout() {},
    OrbitFocusResumePerformance: {
      isAwaitingPaint: () => awaitingPaint,
      deferUntilPaint(_key, operation) {
        releasedOperation = operation;
        return { deferred: true, promise: settlement };
      },
    },
  };
  context.globalThis = context;
  const router = loadSseRouter(context);
  let applied = 0;
  router.on('queue:changed', () => { applied += 1; });
  router._dispatch({
    type: 'queue:changed',
    project: 'orbit',
    queueRowId: 9,
    mutationId: 'late-native-focus',
  });

  scheduled.shift()();
  assert.equal(router._replayBatch.length, 1);
  assert.equal(typeof releasedOperation, 'function');

  // A second/native focus barrier starts after the first barrier released its
  // task but before that task executes. The old implementation returned here,
  // cleared its waiting flag, and left no timer to deliver the mutation.
  const releasedResult = releasedOperation();
  settleDeferred(releasedResult);
  await settlement;
  await Promise.resolve();

  assert.equal(router._replayBatch.length, 1);
  assert.equal(scheduled.length, 1, 'retained work is scheduled again after normal settlement');
  awaitingPaint = false;
  scheduled.shift()();
  assert.equal(applied, 1);
  assert.equal(router._replayBatch.length, 0);
});

test('focus hooks enter the barrier before terminal work and active-window pointerdown is idempotent', () => {
  const resume = extractFunction(dashboardSource, '_pdCliResumeAfterFocusPaint');
  assert.ok(
    resume.indexOf('beginRendererFocus') < resume.indexOf('_pdCliSyncAllRenderVisibility'),
    'the provisional focus barrier must exist before terminal visibility catch-up',
  );
  assert.ok(
    resume.indexOf('const resume') < resume.indexOf('_pdCliRecoverActiveEntries')
      && resume.indexOf('_pdCliRecoverActiveEntries') < resume.indexOf('deferUntilPaint')
      && /deferUntilPaint\?\.\([\s\S]*?'terminal-focus-resume',[\s\S]*?resume,/.test(resume),
    'durable-session recovery must be captured by the post-paint continuation',
  );
  const focus = extractFunction(floatingSource, 'focusWindow');
  assert.match(focus, /alreadyActive\s*&&\s*options\.pointerDown\s*===\s*true/);
  assert.ok(
    focus.indexOf('alreadyActive && options.pointerDown') < focus.indexOf('_pdCliSyncAllRenderVisibility'),
    'an already-active project pointerdown exits before terminal ownership reconciliation',
  );
});

test('idle unfocused flight recorder cancels its continuous frame probe and resumes after paint', () => {
  let focused = true;
  let nextFrame = 0;
  const scheduledFrames = new Map();
  const cancelled = [];
  const listeners = new Map();
  let deferredProbe = null;
  const context = {
    console,
    Date,
    Map,
    Set,
    Promise,
    performance: { now: () => 0 },
    document: { hasFocus: () => focused },
    requestAnimationFrame(callback) {
      const id = ++nextFrame;
      scheduledFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelled.push(id);
      scheduledFrames.delete(id);
    },
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(callback);
    },
    OrbitFocusResumePerformance: {
      deferUntilPaint(_key, operation) {
        deferredProbe = operation;
        return { deferred: true, promise: new Promise(() => {}) };
      },
    },
  };
  context.globalThis = context;
  vm.runInNewContext(recorderSource, context, { filename: 'pipeline-scroll-flight-recorder.js' });
  const recorder = context.OrbitPipelineScrollTrace;

  assert.equal(recorder.diagnostics().animationFrames, 1);
  focused = false;
  listeners.get('blur').forEach((listener) => listener());
  assert.equal(recorder.diagnostics().animationFrames, 0);
  assert.equal(cancelled.length, 1);

  focused = true;
  listeners.get('focus').forEach((listener) => listener());
  assert.equal(recorder.diagnostics().animationFrames, 0, 'focus does not restart diagnostics ahead of paint');
  deferredProbe();
  assert.equal(recorder.diagnostics().animationFrames, 1, 'frame diagnostics resume after the paint barrier');
});
