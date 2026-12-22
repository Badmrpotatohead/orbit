import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'acorn';

class Scope {
  constructor(parent = null) { this.parent = parent; this.bindings = new Map(); }
  get(name) { return this.bindings.has(name) ? this.bindings.get(name) : this.parent?.get(name); }
}

function isExecGitCall(node, scope) {
  const call = node?.type === 'AwaitExpression' ? node.argument : node;
  return call?.type === 'CallExpression' && call.callee.type === 'Identifier' && scope.get(call.callee.name) === 'execGitInWorker';
}

function statusReadsFromExecGitInWorker(source, filename = '<source>') {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const violations = [];
  function visit(node, scope) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) visit(child, scope); return; }
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      const childScope = new Scope(scope);
      for (const statement of node.body) visit(statement, childScope);
      return;
    }
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers) {
        if (specifier.imported?.name === 'execGitInWorker') scope.bindings.set(specifier.local.name, 'execGitInWorker');
      }
      return;
    }
    if (node.type === 'VariableDeclaration') {
      for (const declaration of node.declarations) {
        visit(declaration.init, scope);
        if (declaration.id.type === 'Identifier') scope.bindings.set(declaration.id.name, isExecGitCall(declaration.init, scope) ? 'execGitResult' : 'other');
      }
      return;
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const functionScope = new Scope(scope);
      for (const parameter of node.params) if (parameter.type === 'Identifier') functionScope.bindings.set(parameter.name, 'other');
      visit(node.body, functionScope);
      return;
    }
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier'
      && scope.get(node.object.name) === 'execGitResult' && node.property.type === 'Identifier' && node.property.name === 'status') {
      violations.push(`${filename}:${node.loc.start.line}`);
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'loc' && key !== 'start' && key !== 'end') visit(child, scope);
    }
  }
  visit(ast, new Scope());
  return violations;
}

function sourceFiles(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path);
  }
  return files;
}

test('execGitInWorker resolved values never have status read from their binding', () => {
  const root = resolve('src');
  const violations = sourceFiles(root).flatMap(file => statusReadsFromExecGitInWorker(readFileSync(file, 'utf8'), file));
  assert.deepEqual(violations, []);
  assert.deepEqual(
    statusReadsFromExecGitInWorker("import { execGitInWorker } from './git-executor.js'; async function broken() { const value = await execGitInWorker('.', []); return value.status; }", 'planted.js'),
    ['planted.js:1'],
  );
});
