import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  isDependencySatisfiedForTests,
  isPromptShipped,
} from '../src/server.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';

function withLog(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-dep-gate-'));
  const path = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(path, content, 'utf8');
  try {
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('depends_on DB row: completed status satisfies dependency, partial does not', () => {
  assert.equal(
    isDependencySatisfiedForTests('3461a', { id: 1, status: 'completed' }, null, () => null),
    true,
  );
  assert.equal(
    isDependencySatisfiedForTests('3461a', { id: 1, status: 'partial' }, null, () => null),
    false,
  );
});

test('depends_on DB row: terminal_reason SHIPPED satisfies even when status is not completed', () => {
  assert.equal(
    isDependencySatisfiedForTests('3461a', { id: 7, status: 'partial' }, null, (id) => (id === 7 ? { state: 'SHIPPED' } : null)),
    true,
  );
});

test('partial NEEDS_RECOVERY dependency carries its verdict into actionable block evidence', () => {
  const result = resolveDependencySatisfaction({
    dependency: '6145',
    queueRows: [{
      id: 536,
      status: 'partial',
      terminal_reason: JSON.stringify({ state: 'NEEDS_RECOVERY' }),
    }],
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.resolvedState, 'NEEDS_RECOVERY');
  assert.equal(result.verdict, 'PARTIAL');
  assert.equal(result.message, 'Dependency #6145 is needs recovery');
});

test('depends_on DB row: superseded-by-operator satisfies after the work is committed', () => {
  assert.equal(
    isDependencySatisfiedForTests(
      '498',
      { id: 8, status: 'superseded' },
      null,
      (id) => (id === 8 ? { state: 'SUPERSEDED_BY_OPERATOR' } : null),
    ),
    true,
  );
  assert.equal(
    isDependencySatisfiedForTests('498', { id: 9, status: 'superseded' }, null, () => null),
    false,
    'generic superseded rows are not dependency success without the operator-commit outcome',
  );
});

test('strict log fallback: Shipped as #638 with inline commit satisfies depends_on #638', () => {
  withLog([
    '## PROMPT #640 - Child',
    '**Status:** ✅ Shipped',
    '**Commit:** c8d39a5',
    '**Notes:** Shipped as #638 · c8d39a5',
  ].join('\n'), (logPath) => {
    assert.equal(isPromptShipped('638', logPath), true);
    assert.equal(isDependencySatisfiedForTests('638', null, logPath), true);
  });
});

test('strict log fallback: Shipped as #639 satisfies when the row carries a real commit', () => {
  withLog([
    '## PROMPT #640 - Child',
    '**Status:** ✅ Shipped',
    '**Commit:** abc1234',
    '**Notes:** Shipped as #639',
  ].join('\n'), (logPath) => {
    assert.equal(isPromptShipped('639', logPath), true);
    assert.equal(isDependencySatisfiedForTests('639', null, logPath), true);
  });
});

test('strict log fallback: compact partial suffix row with commit none does not satisfy', () => {
  withLog('| #3461a | ⚠️ | partial parent | none | 2026-06-14 |\n', (logPath) => {
    assert.equal(isPromptShipped('3461a', logPath), false);
    assert.equal(isDependencySatisfiedForTests('3461a', null, logPath), false);
  });
});

test('strict log fallback: shipped status with commit none does not satisfy', () => {
  withLog([
    '## PROMPT #639 - Parent',
    '**Status:** ✅ Shipped',
    '**Commit:** none',
    '**Notes:** Shipped as #639',
  ].join('\n'), (logPath) => {
    assert.equal(isPromptShipped('639', logPath), false);
    assert.equal(isDependencySatisfiedForTests('639', null, logPath), false);
  });
});

test('strict log fallback: missing or suffix-mismatched dependency remains unsatisfied', () => {
  withLog('| #3461a | ✅ | shipped parent | abc1234 | 2026-06-14 |\n', (logPath) => {
    assert.equal(isDependencySatisfiedForTests('3461a', null, logPath), true);
    assert.equal(isDependencySatisfiedForTests('3461', null, logPath), false);
    assert.equal(isDependencySatisfiedForTests('9999', null, logPath), false);
  });
});
