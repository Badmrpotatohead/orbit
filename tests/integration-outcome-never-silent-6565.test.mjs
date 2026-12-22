import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// q10885 / #6563: the agent did the work and committed it, integration reached
// `applying` and then FAILED, and the run read as "integration ran for 7.5
// seconds and silently did nothing". Two of the outcome branches at the
// isolated-run integration seam wrote a terminal reason and logged nothing; a
// later settlement write then overwrote that terminal reason with
// WORK_NOT_INTEGRATED, destroying the only surviving copy of the error text.
//
// The rule this pins: EVERY outcome branch at that seam logs, and the failing
// branches log BEFORE writing a terminal reason, because the terminal reason is
// not durable -- settlement can and does overwrite it.

const SOURCE = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');

function isolatedIntegrationOutcomeBlock() {
  // The branch chain starts at the success case and ends where the surrounding
  // try's catch begins.
  const start = SOURCE.indexOf("if (_isoIntegrationOutcome.state === 'integrated') {");
  assert.notEqual(start, -1, 'the isolated-run integration outcome chain must be findable');
  const end = SOURCE.indexOf('} catch (isoIntegrationError) {', start);
  assert.notEqual(end, -1, 'the outcome chain must be followed by its catch');
  return SOURCE.slice(start, end);
}

function outcomeBranches(block) {
  // Split on the branch boundaries, keeping the condition that opens each one.
  const parts = block.split(/\}\s*else\s*/);
  return parts.map((part, index) => {
    const condition = index === 0
      ? "state === 'integrated'"
      : (part.match(/^if \(([^)]*)\)/) || [, 'terminal else'])[1];
    return { condition, body: part };
  });
}

test('every isolated-run integration outcome branch logs', () => {
  const branches = outcomeBranches(isolatedIntegrationOutcomeBlock());
  assert.ok(branches.length >= 6,
    `expected the full outcome chain, saw ${branches.length} branches`);

  const silent = branches.filter(branch => !/\blog\(/.test(branch.body)).map(branch => branch.condition);
  assert.deepEqual(silent, [],
    'these integration outcome branches write state but log nothing, which is what made q10885 untraceable');
});

test('the failing branches log BEFORE writing a terminal reason, because settlement overwrites it', () => {
  const block = isolatedIntegrationOutcomeBlock();
  for (const marker of ["state === 'conflict'", "_postExitFailure = 'isolated-run-integration-failed'"]) {
    const at = block.indexOf(marker);
    assert.notEqual(at, -1, `${marker} must still be present`);
    const rest = block.slice(at);
    const logAt = rest.indexOf('log(`[worktree-integration]');
    const reasonAt = rest.indexOf('queueSetTerminalReason(');
    assert.notEqual(logAt, -1, `${marker} branch must log`);
    assert.notEqual(reasonAt, -1, `${marker} branch must still set a terminal reason`);
    assert.ok(logAt < reasonAt,
      `${marker} branch must log BEFORE queueSetTerminalReason -- the terminal reason is not durable evidence`);
  }
});

test('the failure log names the outcome state, so a NEW failure mode is not anonymous', () => {
  const block = isolatedIntegrationOutcomeBlock();
  const terminalElse = block.slice(block.indexOf("_postExitFailure = 'isolated-run-integration-failed'"));
  assert.match(terminalElse, /state=\$\{_isoIntegrationOutcome\.state\}/,
    'the catch-all branch is where an unrecognised future state lands; it must print that state');
});

test('proof: a branch that writes state without logging is detected', () => {
  // Keeps the guard above honest against the exact pre-fix shape.
  const preFixShape = `if (outcome.state === 'integrated') {
      log('ok');
    } else if (outcome.state === 'conflict') {
      queueSetTerminalReason(row.id, { state: 'FINALIZING_BLOCKED' });
    }`;
  const branches = outcomeBranches(preFixShape);
  const silent = branches.filter(branch => !/\blog\(/.test(branch.body)).map(branch => branch.condition);
  assert.deepEqual(silent, ["outcome.state === 'conflict'"]);
});
