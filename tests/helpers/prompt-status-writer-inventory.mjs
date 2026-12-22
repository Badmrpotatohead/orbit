// Prompt #6163 — locate direct SQLite writes to prompts.status by syntax,
// not by line number. The inventory records the containing symbol so ordinary
// line drift does not create noise while a moved/new writer remains visible.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as acorn from 'acorn';

const SOURCE_ROOTS = ['src', 'electron'];
const SOURCE_EXTENSIONS = /\.(?:c?js|mjs)$/;
const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage']);
const SQL_METHODS = new Set(['prepare', 'exec']);

function walk(node, ancestors, visit) {
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
  visit(node, ancestors);
  const nextAncestors = [...ancestors, node];
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'range'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, nextAncestors, visit);
    } else {
      walk(value, nextAncestors, visit);
    }
  }
}

function listSourceFiles(root) {
  const files = [];
  const visitDirectory = (directory) => {
    let entries = [];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) visitDirectory(absolute);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name) && !/\.test\.(?:c?js|mjs)$/.test(entry.name)) {
        files.push(absolute);
      }
    }
  };
  for (const sourceRoot of SOURCE_ROOTS) visitDirectory(join(root, sourceRoot));
  return files.sort();
}

function memberName(node) {
  if (!node) return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed && node.property?.type === 'Literal') return String(node.property.value);
  return null;
}

function declaredName(parent, source) {
  if (!parent) return null;
  if (parent.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') return parent.id.name;
  if (parent.type === 'Property' || parent.type === 'MethodDefinition') {
    return parent.key?.name || String(parent.key?.value || '') || null;
  }
  if (parent.type === 'AssignmentExpression') return source.slice(parent.left.start, parent.left.end);
  return null;
}

function containingSymbol(ancestors, source) {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) continue;
    if (node.id?.name) return node.id.name;
    const name = declaredName(ancestors[index - 1], source);
    if (name) return name;
  }
  return '<module>';
}

function collectDeclarations(ast) {
  const declarations = new Map();
  walk(ast, [], (node) => {
    if (node.type !== 'VariableDeclarator' || node.id?.type !== 'Identifier' || !node.init) return;
    const existing = declarations.get(node.id.name) || [];
    existing.push(node);
    declarations.set(node.id.name, existing);
  });
  return declarations;
}

function resolveIdentifier(node, declarations, seen) {
  const candidates = declarations.get(node.name) || [];
  const declaration = candidates.filter(candidate => candidate.start < node.start).at(-1);
  if (!declaration || seen.has(declaration)) return [];
  const nextSeen = new Set(seen).add(declaration);
  return staticStrings(declaration.init, declarations, nextSeen);
}

function cartesianConcat(prefixes, suffixes) {
  const combined = [];
  for (const prefix of prefixes) {
    for (const suffix of suffixes) combined.push(prefix + suffix);
  }
  return combined.slice(0, 64);
}

function staticStrings(node, declarations, seen = new Set()) {
  if (!node) return [];
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node.type === 'Identifier') return resolveIdentifier(node, declarations, seen);
  if (node.type === 'ArrayExpression') {
    const values = [];
    for (const element of node.elements) values.push(...staticStrings(element, declarations, seen));
    return values;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticStrings(node.left, declarations, seen);
    const right = staticStrings(node.right, declarations, seen);
    return cartesianConcat(left.length ? left : ['<dynamic>'], right.length ? right : ['<dynamic>']);
  }
  if (node.type === 'ConditionalExpression') {
    return [...staticStrings(node.consequent, declarations, seen), ...staticStrings(node.alternate, declarations, seen)];
  }
  if (node.type === 'LogicalExpression') {
    return [...staticStrings(node.left, declarations, seen), ...staticStrings(node.right, declarations, seen)];
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && memberName(node.callee) === 'join') {
    const values = staticStrings(node.callee.object, declarations, seen);
    const delimiters = staticStrings(node.arguments[0], declarations, seen);
    return values.length ? [values.join(delimiters[0] ?? ',')] : [];
  }
  if (node.type === 'TemplateLiteral') {
    let results = [node.quasis[0]?.value?.cooked ?? ''];
    for (let index = 0; index < node.expressions.length; index += 1) {
      const values = staticStrings(node.expressions[index], declarations, seen);
      results = cartesianConcat(results, values.length ? values : ['<dynamic>']);
      results = results.map(value => value + (node.quasis[index + 1]?.value?.cooked ?? ''));
    }
    return results;
  }
  return [];
}

function writesPromptStatus(sql) {
  const normalized = String(sql).replace(/[\"`\[\]]/g, ' ');
  const update = /\bUPDATE\s+prompts\s+SET\b([\s\S]*?)(?:\bWHERE\b|$)/gi;
  for (const match of normalized.matchAll(update)) {
    if (/\bstatus\s*=/i.test(match[1])) return true;
  }
  return false;
}

function isSqlExecution(node) {
  return node.type === 'CallExpression'
    && node.callee?.type === 'MemberExpression'
    && SQL_METHODS.has(memberName(node.callee))
    && node.arguments.length > 0;
}

export function extractPromptStatusWritesFromSource(source, relFile = '<source>') {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const declarations = collectDeclarations(ast);
  const writes = [];
  walk(ast, [], (node, ancestors) => {
    if (!isSqlExecution(node)) return;
    const sqlValues = staticStrings(node.arguments[0], declarations);
    if (!sqlValues.some(writesPromptStatus)) return;
    writes.push({
      file: relFile,
      symbol: containingSymbol(ancestors, source),
      line: node.loc.start.line,
    });
  });
  return writes;
}

export function extractPromptStatusWriterInventory(root) {
  const byFile = new Map();
  for (const absolute of listSourceFiles(root)) {
    const source = readFileSync(absolute, 'utf8');
    // Avoid parsing large generated/read-only modules that cannot contain the
    // target table and column. The AST still decides whether a write exists.
    if (!/\bprompts\b/.test(source) || !/\bstatus\b/.test(source)) continue;
    const relFile = relative(root, absolute).split('\\').join('/');
    for (const write of extractPromptStatusWritesFromSource(source, relFile)) {
      const symbols = byFile.get(relFile) || new Set();
      symbols.add(write.symbol);
      byFile.set(relFile, symbols);
    }
  }
  return [...byFile.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([file, symbols]) => ({ file, symbols: [...symbols].sort() }));
}
