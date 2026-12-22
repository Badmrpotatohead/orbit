import assert from 'node:assert/strict';
import test from 'node:test';

import {
  authorizeCompletionLogCorrectionPublication,
  COMPLETION_LOG_CORRECTION_FIXTURE_ROOT_ENV,
} from '../src/completion-log-correction-publication.js';

test('completion-log correction refuses an implicit repository root', () => {
  assert.deepEqual(authorizeCompletionLogCorrectionPublication({ projectRoot: null, env: {} }), {
    ok: false,
    reason: 'explicit_repository_root_required',
  });
  assert.deepEqual(authorizeCompletionLogCorrectionPublication({ projectRoot: 'relative-repository', env: {} }), {
    ok: false,
    reason: 'explicit_repository_root_must_be_absolute',
  });
});

test('completion-log correction refuses a test runner without its fixture root', () => {
  assert.deepEqual(authorizeCompletionLogCorrectionPublication({
    projectRoot: 'C:\\orbit-fixture',
    env: { NODE_TEST_CONTEXT: 'child-v8' },
  }), {
    ok: false,
    reason: 'test_fixture_root_required',
  });
  assert.deepEqual(authorizeCompletionLogCorrectionPublication({
    projectRoot: 'C:\\orbit-fixture',
    env: {
      NODE_TEST_CONTEXT: 'child-v8',
      [COMPLETION_LOG_CORRECTION_FIXTURE_ROOT_ENV]: 'C:\\different-fixture',
    },
  }), {
    ok: false,
    reason: 'test_fixture_root_mismatch',
  });
});

test('completion-log correction accepts only the explicit test fixture root', () => {
  const result = authorizeCompletionLogCorrectionPublication({
    projectRoot: 'C:\\orbit-fixture',
    env: {
      NODE_TEST_CONTEXT: 'child-v8',
      [COMPLETION_LOG_CORRECTION_FIXTURE_ROOT_ENV]: 'C:\\orbit-fixture',
    },
  });
  assert.equal(result.ok, true);
  assert.match(result.projectRoot, /orbit-fixture$/i);
});
