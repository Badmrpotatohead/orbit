import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { boundedIsolationError } from '../src/worktree-run-isolation.js';
import {
  canonicalOrbitRuntimeVersion,
  maxOrbitRuntimeVersion,
  promptLabelsFromCompletionLog,
  runtimeVersionFromCompletionLog,
  runtimeVersionFromPromptLabels,
} from '../src/orbit-runtime-version.js';

const source = relative => readFileSync(resolve(relative), 'utf8');

test('worktree-add failures retain one readable line after progress is suppressed', () => {
  const isolation = source('src/worktree-run-isolation.js');
  assert.match(isolation, /\['worktree', 'add', '--quiet', '-b', ownership\.runBranch/);
  const stored = boundedIsolationError('Receiving objects: 0%\rReceiving objects: 91%\rfatal: invalid baseline\n');
  assert.equal(stored, 'fatal: invalid baseline');
  assert.doesNotMatch(stored, /Receiving objects|\r/);
});

test('waiting cards use structured deferral fields without error-field prose parsing', () => {
  const queue = source('src/queue.js');
  const route = source('src/routes/queue.js');
  const pipeline = source('src/modules/pipeline.js');
  const dashboard = source('src/dashboard.html');

  assert.match(queue, /waitingFor: normalizedWaitingFor,/);
  assert.match(queue, /waitingReason: String\(waitingReason\),/);
  assert.match(queue, /error = NULL,/);
  assert.match(route, /prelaunchDeferral\?\.waitingFor/);
  assert.match(route, /prelaunchDeferral\?\.waitingReason/);
  assert.doesNotMatch(route, /replace\(\/\^Waiting/);
  assert.doesNotMatch(pipeline, /replace\(\/\^Waiting/);
  assert.doesNotMatch(dashboard, /item\.error\.replace\(\/\^Waiting/);
  assert.match(dashboard, /⏸ Waiting/);
  assert.doesNotMatch(dashboard, /⏸ #\$\{esc\(_waitingFor\)\}/);
  assert.match(pipeline, />Live<\/span>/);
});

// #7273 asserted that prompt labels must be ignored. That premise was wrong:
// `2.<highest integrated prompt number>` IS the runtime version contract, and
// removing the derivation left every source launch reporting the checked-in
// package version, stale at 2.163.29 because bumps only happen inside the
// detached build worktree. The comparison helpers below still reject
// non-semver, which is correct; only the label derivation was restored.
test('runtime version derives from the highest prompt label, above the package version', () => {
  assert.equal(canonicalOrbitRuntimeVersion('2.163.29'), '2.163.29');
  assert.equal(canonicalOrbitRuntimeVersion('2.7248'), '');
  assert.equal(canonicalOrbitRuntimeVersion('7248'), '');
  assert.equal(maxOrbitRuntimeVersion('2.163.29', '7248', '2.200.1'), '2.200.1');

  // The derivation raises the reported version to the newest integrated prompt.
  assert.equal(runtimeVersionFromPromptLabels({ currentVersion: '2.163.29', promptLabels: ['7248', '7276'] }), '2.7276');
  // Non-numeric labels are skipped rather than poisoning the result.
  assert.equal(runtimeVersionFromPromptLabels({ currentVersion: '2.163.29', promptLabels: ['bogus', '7290'] }), '2.7290');
  // Suppressed labels do not count.
  assert.equal(
    runtimeVersionFromPromptLabels({ currentVersion: '2.163.29', promptLabels: ['7290'], isSuppressed: () => true }),
    '2.163.29',
  );
  // With no labels it falls back to the supplied version.
  assert.equal(runtimeVersionFromPromptLabels({ currentVersion: '2.163.29', promptLabels: [] }), '2.163.29');
  // A packaged build already above the labels keeps its own version.
  assert.equal(runtimeVersionFromPromptLabels({ currentVersion: '2.99999.0', promptLabels: ['7276'] }), '2.99999.0');
});

test('source runtime version understands compact, detailed, and projection completion records', () => {
  const completionLog = `<!-- ORBIT_RECONCILED_COMPLETION_BLOCK id=one prompt=#7400 commit=abc -->
| #7419 | ✅ | shipped compact row | def | 2026-09-11 |
## PROMPT #7418a — detailed entry
**Status:** ✅ Shipped`;
  assert.deepEqual(promptLabelsFromCompletionLog(completionLog).sort(), ['7400', '7418a', '7419']);
  assert.equal(runtimeVersionFromCompletionLog({
    currentVersion: '2.163.39',
    content: completionLog,
  }), '2.7419');
});

test('Electron and server derive source versions from reachable commit subjects', () => {
  const electron = source('electron/main.js');
  const server = source('src/server.js');
  assert.match(electron, /app\.isPackaged[\s\S]{0,500}sourceRuntimeVersion/);
  assert.match(server, /sourceRuntimeVersion\(sourceRoot, undefined, pkg\.version, _startupGitState\)/);
  assert.match(server, /sourceRuntimeGitState\(sourceRoot\)/);
  assert.match(server, /gitState: _startupGitState/);
  assert.doesNotMatch(electron, /runtimeVersionFromCompletionLog/);
  assert.doesNotMatch(server, /runtimeVersionFromCompletionLog/);
});
