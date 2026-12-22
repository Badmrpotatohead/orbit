import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';

const SOURCE_URL = new URL('../src/spawn/spawn-claude-code.js', import.meta.url);
const source = readFileSync(SOURCE_URL, 'utf8');
const START_MARKER = 'PRE_REGISTRATION_EXIT_GATE_START';
const END_MARKER = 'PRE_REGISTRATION_EXIT_GATE_END';
const ALLOWED_RETURN_HELPERS = new Set(['_exitPreRegistration', '_exitRegisteredProcess']);

function childNodes(node) {
  const children = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item.type === 'string') children.push(item);
    } else if (value && typeof value.type === 'string') {
      children.push(value);
    }
  }
  return children;
}

function directPreRegistrationExitViolations(candidateSource) {
  const start = candidateSource.indexOf(START_MARKER);
  const end = candidateSource.indexOf(END_MARKER);
  assert.ok(start >= 0 && end > start, 'the guarded pre-registration region must have stable boundary markers');
  const ast = parse(candidateSource, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  let spawnFunction = null;
  const locate = (node) => {
    if (node.type === 'FunctionExpression' && node.id?.name === '_spawnClaudeCodeImpl') spawnFunction = node;
    for (const child of childNodes(node)) locate(child);
  };
  locate(ast);
  assert.ok(spawnFunction, '_spawnClaudeCodeImpl must remain statically discoverable');

  const violations = [];
  const visit = (node, nestedFunctionDepth = 0) => {
    if (node.start >= start && node.start < end && nestedFunctionDepth === 0) {
      if (node.type === 'ReturnStatement') {
        const callee = node.argument?.type === 'CallExpression' && node.argument.callee?.type === 'Identifier'
          ? node.argument.callee.name
          : null;
        if (!ALLOWED_RETURN_HELPERS.has(callee)) violations.push(`return at ${node.loc.start.line}`);
      }
      if (node.type === 'ThrowStatement') {
        const callee = node.argument?.type === 'CallExpression' && node.argument.callee?.type === 'Identifier'
          ? node.argument.callee.name
          : null;
        if (callee !== '_throwPreRegistration') violations.push(`throw at ${node.loc.start.line}`);
      }
    }
    for (const child of childNodes(node)) {
      const entersNestedFunction = child !== spawnFunction
        && /^(?:Function|ArrowFunction)/.test(child.type);
      visit(child, nestedFunctionDepth + (entersNestedFunction ? 1 : 0));
    }
  };
  for (const statement of spawnFunction.body.body) {
    visit(statement, /^(?:Function|ArrowFunction)/.test(statement.type) ? 1 : 0);
  }
  return violations;
}

function launchDiagnosticContractViolations(candidateSource) {
  const helperStart = candidateSource.indexOf('const _recordLaunchPreparationDiagnostic =');
  const helperEnd = candidateSource.indexOf('// Worktree isolation Phase 1', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'the centralized diagnostic helper must remain discoverable');
  const helper = candidateSource.slice(helperStart, helperEnd);
  return [
    ['stage log', /log\(`\[launch-pre-registration\] \$\{slug\} q\$\{Number\.isSafeInteger/],
    ['operator-message contract', /evaluateOperatorMessage\(/],
    ['row metadata stamp', /queueMergeMetadata\(/],
    ['fallback reason', /fallback_reason:/],
  ].filter(([, pattern]) => !pattern.test(helper)).map(([label]) => label);
}

test('every direct exit between runner selection and process registration uses the named diagnostic gate', () => {
  assert.deepEqual(directPreRegistrationExitViolations(source), []);
  assert.deepEqual(launchDiagnosticContractViolations(source), []);
});

test('gate rejects a deliberately added bare post-selection return', () => {
  const insertionPoint = source.indexOf('\n', source.indexOf(START_MARKER)) + 1;
  const mutant = `${source.slice(0, insertionPoint)}\n  if (globalThis.__orbitGateMutation) return;\n${source.slice(insertionPoint)}`;
  assert.match(directPreRegistrationExitViolations(mutant).join('\n'), /return at/);
});

test('gate rejects removal of the centralized pre-registration log line', () => {
  const mutant = source.replace('log(`[launch-pre-registration] ${slug} q${Number.isSafeInteger', 'void (`[launch-pre-registration] ${slug} q${Number.isSafeInteger'); // removed log ');
  assert.notEqual(mutant, source, 'negative fixture must remove the real log call');
  assert.match(launchDiagnosticContractViolations(mutant).join('\n'), /stage log/);
});

test('claim resolution refusals and catches stamp the row through the same diagnostic callback', () => {
  const resolutionStart = source.indexOf('export async function resolveIsolationClaimContext');
  const resolutionEnd = source.indexOf("export { plainWorktreeFallbackContext }", resolutionStart);
  const resolution = source.slice(resolutionStart, resolutionEnd);
  assert.match(resolution, /safeToClaim === false[\s\S]*?recordFailure\?\.\('held-commits'/);
  assert.match(resolution, /catch \(error\)[\s\S]*?const gate = [\s\S]*?recordFailure\?\.\(gate,/);
  assert.match(source, /catch \(staleOwnershipErr\)[\s\S]*?_recordLaunchPreparationDiagnostic\(preClaimRow, 'recover-row-before-claim'/);
  assert.match(source, /failedPty\.stopped\) return _exitPreRegistration\('pty-spawn', _ptySpawnCatchReason\(ptyErr\)\)/);
});
