#!/usr/bin/env node
// AST guard for Node 24's Windows child-process rule: .cmd/.bat files must not
// be passed directly to spawn APIs unless an explicit shell is requested.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as espree from 'espree';

const DIRECT_APIS = new Set(['execFileSync', 'execFile', 'spawnSync', 'spawn']);
const SOURCE_EXTENSIONS = new Set(['.cjs', '.js', '.mjs']);
const DEFAULT_ROOTS = ['scripts', 'test', 'tests'];

function walk(target, files = []) {
  const info = fs.statSync(target);
  if (info.isFile()) {
    if (SOURCE_EXTENSIONS.has(path.extname(target))) files.push(target);
    return files;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    walk(path.join(target, entry.name), files);
  }
  return files;
}

function relativePath(file) {
  return path.relative(process.cwd(), file).replaceAll(path.sep, '/');
}

function visit(node, callback, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  callback(node, ancestors);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
    if (Array.isArray(value)) value.forEach(child => visit(child, callback, [...ancestors, node]));
    else if (value && typeof value === 'object') visit(value, callback, [...ancestors, node]);
  }
}

function directApiName(callee) {
  if (callee?.type === 'Identifier' && DIRECT_APIS.has(callee.name)) return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed
      && callee.property?.type === 'Identifier' && DIRECT_APIS.has(callee.property.name)) {
    return callee.property.name;
  }
  return null;
}

function literalValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked || '';
  }
  return null;
}

function collectBindings(ast) {
  const bindings = new Map();
  visit(ast, node => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      bindings.set(node.id.name, node.init);
    }
  });
  return bindings;
}

function resolveBinding(node, bindings, seen = new Set()) {
  if (node?.type !== 'Identifier' || !bindings.has(node.name) || seen.has(node.name)) return node;
  const nextSeen = new Set(seen).add(node.name);
  return resolveBinding(bindings.get(node.name), bindings, nextSeen);
}

function isWindowsPlatformCheck(node, bindings) {
  const resolved = resolveBinding(node, bindings);
  if (resolved?.type !== 'BinaryExpression' || !['===', '=='].includes(resolved.operator)) return false;
  const isProcessPlatform = value => value?.type === 'MemberExpression' && !value.computed
    && value.object?.type === 'Identifier' && value.object.name === 'process'
    && value.property?.name === 'platform';
  return (isProcessPlatform(resolved.left) && literalValue(resolved.right) === 'win32')
    || (isProcessPlatform(resolved.right) && literalValue(resolved.left) === 'win32');
}

function isCmdOrBatch(node, bindings) {
  node = resolveBinding(node, bindings);
  if (!node) return false;
  const literal = literalValue(node);
  if (literal != null) return /\.(?:cmd|bat)$/i.test(literal.trim());
  if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    return isCmdOrBatch(node.consequent || node.left, bindings)
      || isCmdOrBatch(node.alternate || node.right, bindings);
  }
  return false;
}

function objectProperty(object, name) {
  if (object?.type !== 'ObjectExpression') return null;
  for (const property of object.properties) {
    if (property.type !== 'Property' || property.computed) continue;
    const key = property.key?.name ?? property.key?.value;
    if (key === name) return property.value;
  }
  return null;
}

function hasExplicitShell(options, bindings) {
  const shell = resolveBinding(objectProperty(resolveBinding(options, bindings), 'shell'), bindings);
  return shell?.type === 'Literal' && shell.value === true || isWindowsPlatformCheck(shell, bindings);
}

function scanFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const isCommonJs = path.extname(file) === '.cjs';
  const ast = espree.parse(source, {
    ecmaVersion: 'latest',
    sourceType: isCommonJs ? 'script' : 'module',
    loc: true,
    allowHashBang: true,
    ...(isCommonJs && { ecmaFeatures: { globalReturn: true } }),
  });
  const bindings = collectBindings(ast);
  const violations = [];
  visit(ast, node => {
    if (node.type !== 'CallExpression') return;
    const mechanism = directApiName(node.callee);
    if (!mechanism || !isCmdOrBatch(node.arguments[0], bindings)) return;
    if (hasExplicitShell(node.arguments[2], bindings)) return;
    violations.push({
      file: relativePath(file),
      line: node.loc.start.line,
      mechanism,
    });
  });
  return violations;
}

const targets = process.argv.slice(2).map(target => path.resolve(target));
const files = (targets.length ? targets : DEFAULT_ROOTS.flatMap(root => walk(path.resolve(root))));
const violations = files.flatMap(scanFile).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

if (violations.length) {
  for (const hit of violations) {
    console.error(`Windows .cmd/.bat launch without shell: ${hit.file}:${hit.line} (${hit.mechanism})`);
  }
  process.exit(1);
}

console.log(`No Windows .cmd/.bat launches without shell (${files.length} files checked).`);
