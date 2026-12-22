#!/usr/bin/env node
// Fail when a test derives a FILESYSTEM root from a hardcoded absolute path.
//
// This is not a style rule. A test that does
//
//   const root = resolve('C:/Sivants Projects/Orbit');
//   const src  = readFileSync(resolve(root, 'src/server.js'), 'utf8');
//
// resolves to <cwd>/C:/Sivants Projects/Orbit anywhere but one machine, throws
// ENOENT at import, and takes every assertion in the file down with it. The file
// still LOOKS like coverage in the tree and still gets counted by the runner —
// it just cannot fail for the reason it was written. Ten files sat that way here
// long enough for a real contract gap to ride along unnoticed.
//
// Hardcoded absolute paths as FIXTURE DATA are fine and common in this repo — a
// Windows-shaped path is the whole point of tests for path normalization, slot
// scaffolding, and config migration. So the rule is narrow: an absolute literal
// is only a violation when it reaches a filesystem read, either directly or
// through a module-scope binding.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as espree from 'espree';

const ROOT = path.resolve(process.cwd());
const TEST_DIRS = ['test', 'tests'];
const FS_READERS = new Set([
  'readFileSync', 'readdirSync', 'existsSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync',
]);
// Drive-letter roots, and the POSIX home/mount prefixes a developer machine uses.
// Deliberately NOT /tmp or /var — mkdtempSync fixtures live there legitimately.
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\/(?:Users|home|Volumes|opt|srv)\/)/;

function relPath(file) {
  return path.relative(ROOT, file).replaceAll(path.sep, '/');
}

function testFiles() {
  return TEST_DIRS.flatMap((dir) => {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(full)) return [];
    return fs.readdirSync(full)
      .filter((f) => /\.test\.(?:js|mjs)$/.test(f))
      .map((f) => path.join(full, f));
  }).sort();
}

function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walk(child, visit, node);
    } else if (value && typeof value.type === 'string') {
      walk(value, visit, node);
    }
  }
}

// `process.env.SystemRoot || 'C:\\Windows'` is a DEFAULT, not a derived root: the
// dynamic left side wins wherever it is set, so the literal is a last resort rather
// than the source of truth. Skip the fallback arm of ||/?? and treat the rest normally.
function isFallbackArm(node, parent) {
  return parent?.type === 'LogicalExpression'
    && (parent.operator === '||' || parent.operator === '??')
    && parent.right === node
    && parent.left.type !== 'Literal';
}

function absoluteLiteralsIn(node) {
  const found = [];
  walk(node, (n, parent) => {
    if (isFallbackArm(n, parent)) return;
    if (n.type === 'Literal' && typeof n.value === 'string' && ABSOLUTE_PATH.test(n.value)) found.push(n.value);
    if (n.type === 'TemplateLiteral' && n.expressions.length === 0) {
      const raw = n.quasis[0]?.value?.cooked || '';
      if (ABSOLUTE_PATH.test(raw)) found.push(raw);
    }
  });
  return found;
}

function identifiersIn(node) {
  const names = new Set();
  walk(node, (n, parent) => {
    if (n.type !== 'Identifier') return;
    // `obj.prop` — only `obj` is a real reference.
    if (parent?.type === 'MemberExpression' && parent.property === n && !parent.computed) return;
    names.add(n.name);
  });
  return names;
}

function calleeName(node) {
  if (node.type !== 'CallExpression') return null;
  if (node.callee.type === 'Identifier') return node.callee.name;
  if (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier') {
    return node.callee.property.name;
  }
  return null;
}

function checkFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  let ast;
  try {
    ast = espree.parse(source, { ecmaVersion: 'latest', sourceType: 'module', loc: true });
  } catch (error) {
    return [{ file, line: 0, detail: `could not parse: ${error.message}` }];
  }

  // Module-scope bindings whose initializer embeds an absolute path literal, plus
  // anything derived from one. `const p = join(root, 'src/x.js')` is just as dead as
  // reading through `root` itself, so propagate to a fixpoint rather than one level.
  const moduleBindings = [];
  for (const statement of ast.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type !== 'Identifier' || !declarator.init) continue;
      moduleBindings.push({ name: declarator.id.name, init: declarator.init, line: declarator.loc.start.line });
    }
  }

  const taintedRoots = new Map();
  for (const binding of moduleBindings) {
    const literals = absoluteLiteralsIn(binding.init);
    if (literals.length) taintedRoots.set(binding.name, { value: literals[0], line: binding.line });
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const binding of moduleBindings) {
      if (taintedRoots.has(binding.name)) continue;
      for (const referenced of identifiersIn(binding.init)) {
        const source = taintedRoots.get(referenced);
        if (!source) continue;
        taintedRoots.set(binding.name, { value: source.value, line: source.line });
        changed = true;
        break;
      }
    }
  }

  const findings = [];
  const seen = new Set();
  walk(ast, (node) => {
    const name = calleeName(node);
    if (!name || !FS_READERS.has(name)) return;
    for (const argument of node.arguments) {
      const direct = absoluteLiteralsIn(argument);
      if (direct.length) {
        const key = `${node.loc.start.line}:${direct[0]}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({ file, line: node.loc.start.line, detail: `${name}() reads hardcoded absolute path '${direct[0]}'` });
        }
        continue;
      }
      for (const identifier of identifiersIn(argument)) {
        const tainted = taintedRoots.get(identifier);
        if (!tainted) continue;
        const key = `${node.loc.start.line}:${identifier}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          file,
          line: node.loc.start.line,
          detail: `${name}() reads via '${identifier}', a hardcoded absolute path '${tainted.value}' declared at line ${tainted.line}`,
        });
      }
    }
  });
  return findings;
}

const findings = testFiles().flatMap(checkFile);

if (findings.length) {
  console.error('[test-portable-roots] FAIL — a test resolves a filesystem root from a hardcoded absolute path.');
  console.error('A test rooted off one machine dies at import everywhere else, silently taking every');
  console.error('assertion in the file with it. Derive the repo root the way the rest of the suite does:');
  console.error('');
  console.error("  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');");
  console.error('');
  for (const finding of findings) console.error(`  ${relPath(finding.file)}:${finding.line} — ${finding.detail}`);
  console.error('');
  console.error(`[test-portable-roots] ${findings.length} finding(s).`);
  process.exit(1);
}

console.log(`[test-portable-roots] OK — ${testFiles().length} test file(s) derive their roots portably.`);
