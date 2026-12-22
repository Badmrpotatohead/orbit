import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';

const historicalRevision = String(process.env.ORBIT_POST_CLAIM_GATE_REV || '').trim();
const sourceAt = relativePath => historicalRevision
  ? execFileSync('git', ['show', `${historicalRevision}:${relativePath}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  : readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
const spawnSource = sourceAt('src/spawn/spawn-claude-code.js');
const serverSource = sourceAt('src/server.js');

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc') continue;
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value && typeof value === 'object') walk(value, visit);
  }
}

function spawnFunction(source) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  let result = null;
  walk(ast, node => {
    if (node.type === 'FunctionExpression' && node.id?.name === '_spawnClaudeCodeImpl') result = node;
  });
  return result;
}

function guardedWrapper(source) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  let result = null;
  walk(ast, node => {
    if (node.type === 'FunctionDeclaration' && node.id?.name === '_spawnClaudeCodeGuarded') result = node;
  });
  return result;
}

function uncoveredWrapperReturns(source) {
  const fn = guardedWrapper(source);
  assert.ok(fn, 'guarded spawn wrapper must remain discoverable by the gate');
  const claimDeclaration = fn.body.body.find(statement => statement.type === 'VariableDeclaration'
    && statement.declarations.some(declaration => declaration.id?.name === 'claim'));
  const releaseTry = fn.body.body.find(statement => statement.type === 'TryStatement'
    && source.slice(statement.start, statement.end).includes('await _spawnClaudeCodeImpl(')
    && source.slice(statement.finalizer?.start || statement.start, statement.finalizer?.end || statement.end)
      .includes('await _retireUnregisteredIsolationOwnership(claim)'));
  assert.ok(claimDeclaration, 'claim declaration must remain visible to the gate');
  assert.ok(releaseTry, 'spawn call and release primitive must share one try/finally');
  const uncovered = [];
  function visitStatement(node) {
    if (!node || typeof node !== 'object') return;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    if (node.type === 'ReturnStatement') uncovered.push(node.loc.start.line);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      if (Array.isArray(value)) value.forEach(visitStatement);
      else if (value && typeof value === 'object') visitStatement(value);
    }
  }
  for (const statement of fn.body.body) {
    if (statement.start <= claimDeclaration.end || statement === releaseTry) continue;
    visitStatement(statement);
  }
  return uncovered;
}

function analyzePostClaimReturns(source) {
  const fn = spawnFunction(source);
  assert.ok(fn, 'spawn implementation must remain discoverable by the gate');
  const claimLine = source.slice(0, source.indexOf('const row = targetRowId')).split(/\r?\n/).length;
  const registeredLine = source.slice(0, source.indexOf('await registerSpawnedProcess({')).split(/\r?\n/).length;
  const returns = [];

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node !== fn && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    if (node.type === 'ReturnStatement'
        && node.loc.start.line > claimLine
        && node.loc.start.line < registeredLine) {
      returns.push(node.loc.start.line);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(fn);
  return returns;
}

test('every post-claim exit is covered by the unconditional idempotent release primitive', () => {
  const returns = analyzePostClaimReturns(spawnSource);
  assert.ok(returns.length >= 40, `expected the gate to inventory the broad post-claim surface, saw ${returns.length}`);
  assert.match(serverSource, /finally\s*\{[\s\S]*?await _retireUnregisteredIsolationOwnership\(claim\)[\s\S]*?_releaseDispatchSlotReservation/);
  assert.deepEqual(uncoveredWrapperReturns(serverSource), []);
  assert.match(serverSource, /if \(claim\.spawned\) return true;/, 'registered/live work must be preserved by the primitive');
  assert.doesNotMatch(spawnSource, /_isoRetireUnregisteredRunOwnership/, 'spawn exits may not bypass the shared adapter');
  assert.doesNotMatch(spawnSource, /releaseIsolationClaim\s*:/, 'queue transitions may not perform their own slot unwind');
});

test('q10464/q10466 pending fallback cannot return without the shared primitive', () => {
  assert.match(spawnSource, /releasePreSpawnClaimToPending\([\s\S]*?return;/,
    'the pending fallback shape must remain in the enumerated post-claim surface');
  assert.match(serverSource,
    /try\s*\{[\s\S]*?await _spawnClaudeCodeImpl\([\s\S]*?finally\s*\{[\s\S]*?await _retireUnregisteredIsolationOwnership\(claim\);/,
    'a pending fallback must cross the shared release primitive before the wrapper returns');
});

test('gate detects a deliberately-added non-conforming post-claim exit', () => {
  const mutant = serverSource.replace(
    'const claim = {}; // _spawnClaudeCodeImpl fills { slug, rowId, sessionId, spawned }',
    'const claim = {}; // _spawnClaudeCodeImpl fills { slug, rowId, sessionId, spawned }\n    if (claim) return { launched: false, reason: \'deliberately-non-conforming\' };',
  );
  assert.deepEqual(uncoveredWrapperReturns(serverSource), []);
  assert.ok(uncoveredWrapperReturns(mutant).length > 0, 'the synthetic bypass must fail the gate');
});
