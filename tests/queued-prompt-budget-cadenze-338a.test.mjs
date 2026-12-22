import test from 'node:test';
import assert from 'node:assert/strict';
import { composeQueuedAgentPromptWithinBudget } from '../src/queued-prompt-composer.js';

const compose = ({ taskBytes, boardBytes, suffixBytes }) => {
  const task = 'T'.repeat(taskBytes);
  const boardDigest = 'B'.repeat(boardBytes);
  const suffix = 'F'.repeat(suffixBytes);
  const metadata = {};
  const result = composeQueuedAgentPromptWithinBudget({
    applyAgentPreamble: (_project, _root, content) => content,
    promptContent: task,
    options: { boardDigest, compositionMetadata: metadata },
    runAnchor: 'ORBIT_CODEX_RUN_ANCHOR:cadenze:12493',
  }, { payloadSuffix: suffix, byteCeiling: 30000 });
  return { result, task, boardDigest, suffix, metadata };
};

test('a retry near the Cadenze #338a ceiling keeps its task and report while omitting the Board digest', () => {
  const { result, task, boardDigest, suffix, metadata } = compose({
    taskBytes: 26000,
    boardBytes: 2486,
    suffixBytes: 3619,
  });
  assert.equal(metadata.boardDigestOmittedForBudget, true);
  assert.equal(metadata.boardDigestOmittedBytes, 2486);
  assert.equal(metadata.boardDigestBytes, 0);
  assert.ok(result.payload.startsWith(task));
  assert.ok(!result.payload.includes(boardDigest));
  assert.ok(result.payload.includes('ORBIT_CODEX_RUN_ANCHOR:cadenze:12493'));
  assert.ok(Buffer.byteLength(result.payload + suffix, 'utf8') <= 30000);
});

test('a Board digest remains when the whole dispatch fits', () => {
  const { result, boardDigest, metadata } = compose({ taskBytes: 20000, boardBytes: 2486, suffixBytes: 3619 });
  assert.ok(result.payload.includes(boardDigest));
  assert.equal(metadata.boardDigestOmittedForBudget, undefined);
});

test('an oversized task still exceeds the ceiling after optional context is omitted', () => {
  const { result, suffix, metadata } = compose({ taskBytes: 30000, boardBytes: 2486, suffixBytes: 3619 });
  assert.equal(metadata.boardDigestOmittedForBudget, true);
  assert.ok(Buffer.byteLength(result.payload + suffix, 'utf8') > 30000);
});
