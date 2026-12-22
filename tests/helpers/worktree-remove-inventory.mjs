import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { parse } from 'acorn';

const SOURCE_ROOTS = Object.freeze(['src', 'scripts', 'tools']);
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const SHELL_EXTENSIONS = new Set(['', '.sh', '.ps1', '.py', '.cmd', '.command', '.nsh', '.service', '.ts', '.tsx']);
const AUTHORITY_FILE = 'src/worktree-removal-authority.js';
const AUTHORITY_EXPORT = 'removeOwnedWorktree';

function sourceFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (SOURCE_EXTENSIONS.has(extname(entry.name)) || SHELL_EXTENSIONS.has(extname(entry.name))) files.push(path);
    }
  };
  for (const sourceRoot of SOURCE_ROOTS) visit(join(root, sourceRoot));
  return files;
}

function walk(node, visitor, parent = null) {
  if (!node || typeof node !== 'object') return;
  visitor(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visitor, node);
    } else if (value?.type) {
      walk(value, visitor, node);
    }
  }
}

function collectBindings(ast) {
  const bindings = new Map();
  walk(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      bindings.set(node.id.name, node.init);
    }
  });
  return bindings;
}

function staticValue(node, bindings, seen = new Set()) {
  if (!node) return { known: false, value: undefined };
  if (node.type === 'Literal') return { known: true, value: node.value };
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return { known: true, value: node.quasis[0]?.value?.cooked ?? '' };
  }
  if (node.type === 'Identifier' && bindings.has(node.name) && !seen.has(node.name)) {
    const next = new Set(seen);
    next.add(node.name);
    return staticValue(bindings.get(node.name), bindings, next);
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticValue(node.left, bindings, seen);
    const right = staticValue(node.right, bindings, seen);
    if (left.known && right.known) return { known: true, value: `${left.value}${right.value}` };
  }
  return { known: false, value: undefined };
}

function arrayWords(node, bindings, seen = new Set()) {
  if (!node) return null;
  if (node.type === 'Identifier' && bindings.has(node.name) && !seen.has(node.name)) {
    const next = new Set(seen);
    next.add(node.name);
    return arrayWords(bindings.get(node.name), bindings, next);
  }
  if (node.type !== 'ArrayExpression') return null;
  return node.elements.map((element) => {
    if (!element || element.type === 'SpreadElement') return null;
    const value = staticValue(element, bindings);
    return value.known ? String(value.value) : null;
  });
}

function containsWorktreeRemove(words) {
  if (!words) return false;
  for (let index = 0; index < words.length - 1; index += 1) {
    if (words[index] === 'worktree' && (words[index + 1] === 'remove' || words[index + 1] == null)) return true;
  }
  return false;
}

function shellContainsWorktreeRemove(node, bindings) {
  const value = staticValue(node, bindings);
  if (!value.known || typeof value.value !== 'string') return false;
  return /(?:^|[;&|]\s*)git(?:\.exe)?\s+worktree\s+remove(?:\s|$)/i.test(value.value);
}

function callName(callee) {
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

function callReachesRemoval(node, bindings) {
  if (node.type !== 'CallExpression') return false;
  for (const argument of node.arguments) {
    if (containsWorktreeRemove(arrayWords(argument, bindings))) return true;
    if (argument?.type === 'ObjectExpression') {
      for (const property of argument.properties || []) {
        const key = property.key?.name ?? property.key?.value;
        if ((key === 'args' || key === 'argv') && containsWorktreeRemove(arrayWords(property.value, bindings))) return true;
      }
    }
  }
  const name = callName(node.callee);
  if (/^(?:exec|execSync|shell|shellSync|command)$/i.test(String(name || ''))) {
    return node.arguments.some(argument => shellContainsWorktreeRemove(argument, bindings));
  }
  return false;
}

export function inventoryWorktreeRemoveInvocations(projectRoot) {
  const root = resolve(projectRoot);
  const invocations = [];
  for (const path of sourceFiles(root)) {
    const source = readFileSync(path, 'utf8');
    const file = relative(root, path).replace(/\\/g, '/');
    if (!SOURCE_EXTENSIONS.has(extname(path))) {
      const shellPattern = /(?:git(?:\.exe)?\s+[^\r\n]{0,120}?worktree\s+remove|worktree[\s'",]+remove)/gi;
      for (const match of source.matchAll(shellPattern)) {
        invocations.push({
          file,
          line: source.slice(0, match.index).split(/\r?\n/).length,
          callee: '<shell>',
        });
      }
      continue;
    }
    const ast = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowHashBang: true,
      allowReturnOutsideFunction: true,
    });
    const bindings = collectBindings(ast);
    walk(ast, (node) => {
      if (!callReachesRemoval(node, bindings)) return;
      invocations.push({
        file,
        line: node.loc.start.line,
        callee: callName(node.callee) || '<expression>',
      });
    });
  }
  const packagePath = join(root, 'package.json');
  if (existsSync(packagePath)) {
    const source = readFileSync(packagePath, 'utf8');
    for (const match of source.matchAll(/git(?:\.exe)?\s+[^\r\n"]{0,120}?worktree\s+remove/gi)) {
      invocations.push({ file: 'package.json', line: source.slice(0, match.index).split(/\r?\n/).length, callee: '<package-script>' });
    }
  }
  return invocations;
}

// Reviewed exceptions: file -> exact number of direct invocations allowed.
// scripts/run-pre-push-at-refs.mjs removes its own pre-push scratch checkouts.
// It runs as a git hook (copied into sandbox repos by tests/git-secret-gates-7886
// without Orbit's src tree), detaches every dependency link before any force
// remove, and falls back to a guarded delete; tests/pre-push-junction-safety-6954
// and tests/pre-push-scratch-cleanup pin that design (#8045). A new call, even in
// this file, still fails the gate.
const REVIEWED_EXCEPTIONS = Object.freeze({ 'scripts/run-pre-push-at-refs.mjs': 2 });

export function assertSingleWorktreeRemovalAuthority(projectRoot) {
  const all = inventoryWorktreeRemoveInvocations(projectRoot);
  const excepted = new Map();
  for (const entry of all) {
    if (REVIEWED_EXCEPTIONS[entry.file]) excepted.set(entry.file, (excepted.get(entry.file) || 0) + 1);
  }
  const invocations = all.filter(entry => !(entry.file in REVIEWED_EXCEPTIONS && excepted.get(entry.file) <= REVIEWED_EXCEPTIONS[entry.file]));
  const violations = invocations.filter(entry => entry.file !== AUTHORITY_FILE);
  if (violations.length > 0) {
    const detail = violations.map(entry => `${entry.file}:${entry.line} (${entry.callee})`).join('\n');
    throw new Error(`git worktree removal bypasses ${AUTHORITY_EXPORT}:\n${detail}`);
  }
  if (invocations.length !== 1) {
    throw new Error(`expected exactly one sanctioned git worktree removal invocation in ${AUTHORITY_FILE}; found ${invocations.length}`);
  }
  return invocations[0];
}
