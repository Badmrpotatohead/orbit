import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'acorn';

import { createSpawnClaudeCodeImpl } from '../src/spawn/spawn-claude-code.js';

const ROOT = join(import.meta.dirname, '..');

function visit(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, visitor);
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      visit(value, visitor);
    }
  }
}

function propertyNames(pattern) {
  return pattern.properties
    .filter(property => property.type === 'Property' && !property.computed)
    .map(property => property.key.name || property.key.value)
    .filter(Boolean);
}

test('#6238 server supplies every dependency destructured by the extracted spawn factory', async () => {
  const [serverSource, spawnSource] = await Promise.all([
    readFile(join(ROOT, 'src', 'server.js'), 'utf8'),
    readFile(join(ROOT, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8'),
  ]);
  const parseOptions = { ecmaVersion: 'latest', sourceType: 'module' };
  const serverAst = parse(serverSource, parseOptions);
  const spawnAst = parse(spawnSource, parseOptions);

  let requiredPattern = null;
  visit(spawnAst, node => {
    if (requiredPattern || node.type !== 'FunctionDeclaration' || node.id?.name !== 'createSpawnClaudeCodeImpl') return;
    const declaration = node.body.body.find(statement =>
      statement.type === 'VariableDeclaration'
      && statement.declarations.some(item => item.id?.type === 'ObjectPattern' && item.init?.name === 'dependencies'));
    requiredPattern = declaration?.declarations.find(item => item.id?.type === 'ObjectPattern')?.id || null;
  });

  let providedObject = null;
  visit(serverAst, node => {
    if (providedObject || node.type !== 'CallExpression' || node.callee?.name !== 'createSpawnClaudeCodeImpl') return;
    if (node.arguments[0]?.type === 'ObjectExpression') providedObject = node.arguments[0];
  });

  assert.ok(requiredPattern, 'spawn factory dependency destructuring must remain discoverable');
  assert.ok(providedObject, 'server spawn factory call must remain discoverable');
  const required = new Set(propertyNames(requiredPattern));
  const provided = new Set(propertyNames(providedObject));
  const missing = [...required].filter(name => !provided.has(name)).sort();
  assert.deepEqual(missing, [], `server omitted extracted spawn dependencies: ${missing.join(', ')}`);
});

test('#6238 missing runtime assertion fails before any launch preparation can run', () => {
  assert.throws(
    () => createSpawnClaudeCodeImpl({}),
    /requires _isoAssertPoolWorkerRuntimeCompatibility/,
  );
  assert.equal(typeof createSpawnClaudeCodeImpl({ _isoAssertPoolWorkerRuntimeCompatibility() {} }), 'function');
});
