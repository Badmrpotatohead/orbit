import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeWaitingDependencyResolution, assignAndEnqueue, parseDependsOn } from '../src/queue.js';

function makeRow({ id, project = null, prompt_number, content, status = 'waiting', error = null }) {
  return { id, project, prompt_number, content, status, error };
}

test('waiting prompts release only when every dependency is completed', () => {
  const waitingRows = [
    makeRow({
      id: 10,
      prompt_number: '10',
      content: '[Orbit] Prompt #10 — follow-up\ncomplexity: low\ndepends_on: 1, 2',
    }),
  ];
  const lookup = (promptNumber) => {
    if (promptNumber === '1') return { status: 'completed', verdict: 'shipped' };
    if (promptNumber === '2') return { status: 'pending' };
    return null;
  };

  const blocked = analyzeWaitingDependencyResolution(waitingRows, lookup);
  assert.deepEqual(blocked.releaseIds, []);
  assert.deepEqual(blocked.noteUpdates, [{
    id: 10,
    note: 'Dependency #2 unconfirmable - manual review required',
  }]);

  const released = analyzeWaitingDependencyResolution(waitingRows, (promptNumber) => {
    if (promptNumber === '1' || promptNumber === '2') return { status: 'completed', verdict: 'shipped' };
    return null;
  });
  assert.deepEqual(released.releaseIds, [10]);
});

test('failed and cancelled dependencies keep waiting prompts parked with a note', () => {
  const waitingRows = [
    makeRow({
      id: 11,
      prompt_number: '11',
      content: '[Orbit] Prompt #11 — follow-up\ncomplexity: low\ndepends_on: 7',
    }),
    makeRow({
      id: 12,
      prompt_number: '12',
      content: '[Orbit] Prompt #12 — follow-up\ncomplexity: low\ndepends_on: 8',
    }),
  ];
  const lookup = (promptNumber) => {
    if (promptNumber === '7') return { status: 'failed', verdict: 'failed' };
    if (promptNumber === '8') return { status: 'cancelled', verdict: 'cancelled' };
    return null;
  };

  const result = analyzeWaitingDependencyResolution(waitingRows, lookup);
  assert.deepEqual(result.releaseIds, []);
  assert.equal(result.noteUpdates.length, 2);
  assert.match(result.noteUpdates[0].note, /Dependency #7 failed — manual review required/);
  assert.match(result.noteUpdates[1].note, /Dependency #8 cancelled — manual review required/);
});

test('circular waiting dependencies are detected and skipped', () => {
  const waitingRows = [
    makeRow({
      id: 21,
      prompt_number: '21',
      content: '[Orbit] Prompt #21 — cycle A\ncomplexity: low\ndepends_on: 22',
    }),
    makeRow({
      id: 22,
      prompt_number: '22',
      content: '[Orbit] Prompt #22 — cycle B\ncomplexity: low\ndepends_on: 21',
    }),
  ];
  const result = analyzeWaitingDependencyResolution(waitingRows, (promptNumber) => {
    if (promptNumber === '21' || promptNumber === '22') return { status: 'waiting' };
    return null;
  });

  assert.equal(result.releaseIds.length, 0);
  assert.equal(result.noteUpdates.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Circular dependency detected:/);
});

test('foreign project dependencies preserve their scope and release from the foreign row', () => {
  const waitingRows = [
    makeRow({
      id: 31,
      prompt_number: '31',
      project: 'hereforit',
      content: '[HereForIt] Prompt #31 — cross-project\ncomplexity: low\ndepends_on: OrBiT # 5577',
    }),
  ];
  const pending = analyzeWaitingDependencyResolution(waitingRows, (dep) => {
    assert.equal(dep, 'orbit#5577');
    return { status: 'pending' };
  });
  assert.deepEqual(pending.releaseIds, []);

  const released = analyzeWaitingDependencyResolution(waitingRows, (dep) => {
    assert.equal(dep, 'orbit#5577');
    return { status: 'completed', verdict: 'shipped' };
  });
  assert.deepEqual(released.releaseIds, [31]);
});

test('invalid dependency tokens reject instead of being silently dropped', () => {
  assert.deepEqual(parseDependsOn('depends_on: 42, orbit # 5577'), ['42', 'orbit#5577']);
  assert.throws(
    () => parseDependsOn('depends_on: orbit5577'),
    /Invalid depends_on token "orbit5577".*Accepted forms: "5577" or "orbit#5577"/,
  );
});

test('bare prompt numbers in prose are never treated as dependencies', () => {
  assert.deepEqual(parseDependsOn('[Orbit] Prompt #604 — Mention\ncomplexity: low\n\nThis follows up on #603.'), []);
  assert.deepEqual(parseDependsOn('[Orbit] Prompt #604 — Explain\ncomplexity: low\n\nDepends on 3 factors described below.'), []);
  assert.deepEqual(parseDependsOn('[Orbit] Prompt #604 — Header\ncomplexity: low\ndepends_on: 630\n\nBody mentions #603.'), ['630']);
});

test('dependency-like header prose fails closed instead of launching independently', () => {
  for (const declaration of [
    'Depends on Marketing Prompt #5',
    'Depends on #5',
    'depends-on: #5',
    'depends_on #5',
  ]) {
    assert.throws(
      () => parseDependsOn(`[Marketing] Prompt #8 — Draft\ncomplexity: high\n${declaration}`),
      (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION'
        && /Use a standalone "depends_on: #5" line/.test(error.message),
      declaration,
    );
  }
});

test('canonical dependency headers accept number-only references and reject empty values', () => {
  assert.deepEqual(
    parseDependsOn('[Marketing] Prompt #8 — Draft\ncomplexity: high\ndepends_on: #5, #6'),
    ['5', '6'],
  );
  assert.throws(
    () => parseDependsOn('[Marketing] Prompt #8 — Draft\ncomplexity: high\ndepends_on:'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
  assert.throws(
    () => parseDependsOn('[Marketing] Prompt #8 — Draft\ncomplexity: high\ndepends_on: #5 (tenant foundation)'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION'
      && /do not add prose/.test(error.message),
  );
});

test('atomic enqueue rejects malformed dependency intent before queue authority work', () => {
  assert.throws(
    () => assignAndEnqueue(
      'marketing',
      '[Marketing] Prompt #8 — Draft\ncomplexity: high\nDepends on Marketing Prompt #5',
    ),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
});
