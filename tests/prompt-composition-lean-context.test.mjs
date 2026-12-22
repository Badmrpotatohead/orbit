import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { composeQueuedAgentPrompt } from '../src/queued-prompt-composer.js';
import { applyAgentPreamble } from '../src/server.js';

const BASELINE_BYTES = 17_057;
const MAX_REDUCED_BYTES = Math.floor(BASELINE_BYTES * 0.60);
const KNOWN_MOJIBAKE = /â€”|â€¦|âš|ï¸|Ã¢/;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-lean-composition-'));
  writeFileSync(join(root, 'AGENTS.md'), 'CODEX CANONICAL RULES', 'utf8');
  writeFileSync(join(root, 'CLAUDE.md'), 'CLAUDE CANONICAL RULES', 'utf8');
  writeFileSync(join(root, 'ORBIT.md'), 'STALE OVERLAPPING ORBIT RULES', 'utf8');
  return root;
}

function taskOfBytes(bytes = 4_900) {
  const items = Array.from({ length: 25 }, (_, index) => `- verification item ${String(index + 1).padStart(2, '0')} stays exact`);
  const suffix = `\n\n## Verification\n${items.join('\n')}\n\n## FAILURE CONDITIONS\n- task bytes change`;
  const prefix = '[Orbit] Prompt #6803 — Lean composition\ncomplexity: high\n\n## Task\n';
  const padding = bytes - Buffer.byteLength(prefix + suffix, 'utf8');
  assert.ok(padding >= 0);
  return `${prefix}${'x'.repeat(padding)}${suffix}`;
}

function compose(root, { runner, executionMode, chainRecordMode = null, task = 'Implement the task.' }) {
  const compositionMetadata = {};
  return composeQueuedAgentPrompt({
    applyAgentPreamble,
    projectConfig: { path: root, gitPublish: { mode: 'push-upstream' }, settings: { worktree: { canonicalBranch: 'main' } } },
    executionRoot: root,
    promptContent: task,
    projectSlug: 'orbit',
    options: {
      isCodeSession: true,
      codingCapable: true,
      runner,
      executionMode,
      chainRecordMode,
      assignedPromptNumber: '6803',
      compositionMetadata,
    },
    runAnchor: runner === 'codex' ? 'ORBIT_RUN_ANCHOR:orbit:6803:fixture' : null,
  });
}

test('production composer emits one coherent contract for every runner/worktree mode', () => {
  const root = fixture();
  try {
    const cases = [
      { runner: 'codex', executionMode: 'isolated', marker: 'ORBIT_ISOLATED_WORKTREE_POLICY', writesLog: false, auto: 'AGENTS.md' },
      { runner: 'codex', executionMode: 'shared', marker: 'ORBIT_SHARED_WORKTREE_POLICY', writesLog: true, auto: 'AGENTS.md' },
      { runner: 'claude', executionMode: 'isolated', marker: 'ORBIT_ISOLATED_WORKTREE_POLICY', writesLog: false, auto: 'CLAUDE.md' },
      { runner: 'claude', executionMode: 'shared', marker: 'ORBIT_SHARED_WORKTREE_POLICY', writesLog: true, auto: 'CLAUDE.md' },
      { runner: 'codex', executionMode: 'persistent_worktree', chainRecordMode: 'persistent_worktree', marker: 'ORBIT_PERSISTENT_WORKTREE_POLICY', writesLog: true, auto: 'AGENTS.md' },
    ];
    for (const entry of cases) {
      const { payload, compositionMetadata } = compose(root, entry);
      assert.equal((payload.match(new RegExp(`\\[${entry.marker} v\\d+\\]`, 'g')) || []).length, 1, `${entry.runner}/${entry.executionMode}`);
      for (const other of ['ORBIT_SHARED_WORKTREE_POLICY', 'ORBIT_ISOLATED_WORKTREE_POLICY', 'ORBIT_PERSISTENT_WORKTREE_POLICY']) {
        if (other !== entry.marker) assert.doesNotMatch(payload, new RegExp(other), `${entry.runner}/${entry.executionMode}`);
      }
      assert.match(payload, /queued execution contract/);
      assert.doesNotMatch(payload, /STALE OVERLAPPING ORBIT RULES|CODEX CANONICAL RULES|CLAUDE CANONICAL RULES/);
      if (entry.writesLog) assert.match(payload, /prepend this entry to COMPLETION_LOG\.archive\.md/);
      else assert.match(payload, /Do NOT write COMPLETION_LOG\.md or COMPLETION_LOG\.archive\.md/);
      assert.equal(compositionMetadata.policyMode, entry.executionMode === 'persistent_worktree' ? 'persistent' : entry.executionMode);
    }

    const persistent = compose(root, cases.at(-1)).payload;
    assert.match(persistent, /Do not integrate this member separately/);
    assert.match(persistent, /Orbit integrates the chain once at close/);
    assert.doesNotMatch(persistent, /In the shared canonical checkout/);

    const api = compose(root, { runner: 'api-executor', executionMode: 'shared' }).payload;
    assert.match(api, /ORBIT EXECUTION RULES/);
    assert.doesNotMatch(api, /STALE OVERLAPPING ORBIT RULES/);
    assert.doesNotMatch(api, /CODEX CANONICAL RULES|CLAUDE CANONICAL RULES/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('representative production payload is at least 40% leaner and preserves task and checks verbatim', () => {
  const root = fixture();
  try {
    const task = taskOfBytes();
    const { payload, compositionMetadata } = compose(root, { runner: 'codex', executionMode: 'isolated', task });
    assert.equal(Buffer.byteLength(task, 'utf8'), 4_900);
    assert.ok(payload.includes(task), 'task body must remain a verbatim contiguous substring');
    for (let index = 1; index <= 25; index += 1) {
      const item = `verification item ${String(index).padStart(2, '0')} stays exact`;
      assert.equal(payload.split(item).length - 1, 1, item);
    }
    assert.ok(Buffer.byteLength(payload, 'utf8') <= MAX_REDUCED_BYTES, `${Buffer.byteLength(payload, 'utf8')} > ${MAX_REDUCED_BYTES}`);
    assert.equal(compositionMetadata.taskBodyBytes, 4_900);
    assert.ok(compositionMetadata.finalizationContractBytes > 0);
    assert.ok(compositionMetadata.systemBytes > 0);
    assert.ok(compositionMetadata.policyBytes > 0);
    assert.ok(compositionMetadata.runAnchorBytes > 0);
    assert.equal(compositionMetadata.finalPayloadBytes, Buffer.byteLength(payload, 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queued context omits Product Defaults unless task classification identifies prompt routing', () => {
  const root = fixture();
  try {
    const generic = compose(root, { runner: 'codex', executionMode: 'isolated', task: 'Fix a button color.' }).payload;
    const routing = compose(root, { runner: 'codex', executionMode: 'isolated', task: 'Fix prompt routing and product defaults.' }).payload;
    assert.doesNotMatch(generic, /Orbit Product Defaults/);
    assert.match(routing, /Orbit Product Defaults/);
    assert.match(generic, /Agent Operating Rules/);
    assert.match(generic, /Orbit Workflow/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('production payload remains valid UTF-8 and contains no known mojibake', () => {
  const root = fixture();
  try {
    const { payload } = compose(root, { runner: 'codex', executionMode: 'isolated', task: 'Preserve punctuation — exactly.' });
    assert.equal(Buffer.from(payload, 'utf8').toString('utf8'), payload);
    assert.doesNotMatch(payload, KNOWN_MOJIBAKE);
    assert.match(payload, /\[ORBIT SYSTEM — read before anything else\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
