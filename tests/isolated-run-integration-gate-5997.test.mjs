import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const server = readFileSync(resolve(__dirname, '../src/server.js'), 'utf8');
const integration = readFileSync(resolve(__dirname, '../src/worktree-run-integration.js'), 'utf8');

// The gate used to read `_isolatedRunWorktree && !useAntigravity && code === 0
// && !signal`. An agent that committed to run/qN and was then SIGTERMed — signal
// 15 is routine here — never reached integration at all, so the commit stranded
// on the run branch, the pool slot was correctly held rather than reset, and the
// row reported failed. orbit q221 and blc q222 both had integration_method,
// integrated_commit_hash and integrated_at NULL: never ATTEMPTED, never logged.
test('integration is not gated on a clean process exit', () => {
  const gate = server.match(/if \(exitCtx\._isolatedRunWorktree && !exitCtx\.useAntigravity[^)]*\) \{/);
  assert.ok(gate, 'isolated-run integration gate not found');
  assert.doesNotMatch(gate[0], /code === 0/, 'exit code must not gate integration');
  assert.doesNotMatch(gate[0], /!signal/, 'signal must not gate integration');
  assert.equal(gate[0], 'if (exitCtx._isolatedRunWorktree && !exitCtx.useAntigravity) {');
});

test('a dirty exit is recorded rather than used to discard the run', () => {
  assert.match(
    server,
    /if \(code !== 0 \|\| signal\) \{\s*\n\s*log\(`\[worktree-integration\][^`]*integrating anyway/,
    'a non-clean exit must log that integration proceeds anyway',
  );
});

// The absence of any log line is what made this invisible for so long.
test('a skipped integration always says so', () => {
  assert.match(
    server,
    /\} else if \(exitCtx\._isolatedRunWorktree\) \{[\s\S]{0,600}?log\(`\[worktree-integration\][^`]*skipped/,
    'skipping integration for an isolated run must be logged',
  );
});

// The outer gate was redundant as well as harmful: the transaction decides for
// itself whether there is anything to integrate.
test('the integration transaction records processExit but never gates on it', () => {
  assert.match(integration, /processExit: processExit && typeof processExit === 'object'/);

  const gatingUse = integration.match(/(?:if|while|\?|&&|\|\|)[^\n]*processExit\.(?:exitCode|signal|killedByMonitor)/g) || [];
  const recordingLine = /\? \{ exitCode: processExit\.exitCode \?\? null/;
  const realGates = gatingUse.filter(line => !recordingLine.test(line));
  assert.deepEqual(realGates, [], `processExit must stay diagnostic, found: ${realGates.join(' | ')}`);
});

test('the transaction still short-circuits when there is genuinely nothing to integrate', () => {
  assert.match(integration, /recordAlreadyDone\(\{ mode: 'no-new-commits'/);
  assert.match(integration, /recordAlreadyDone\(\{ mode: 'commits-already-reachable'/);
});
