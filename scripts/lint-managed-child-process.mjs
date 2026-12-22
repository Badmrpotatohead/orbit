// A new runtime launch must enter the shared policy. Test modules are protected
// by the Electron test preload, which is checked below and exercised by the
// real Windows process fixture. All application/script/worker modules are
// checked at the import boundary rather than counting `windowsHide` tokens.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as espree from 'espree';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const directModule = /^(?:node:)?child_process$/;
export const DIRECT_IMPORT_EXCEPTIONS = Object.freeze({
  'src/managed-child-process.cjs': 'launch authority: captures native methods before installing policy',
  'src/agent-browser-preload.cjs': 'browser helper boundary: wraps the native module to govern operator requested browser launches',
});

function walk(directory, files = []) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) walk(path, files);
    else if (/\.(?:cjs|mjs|js)$/.test(item.name) && !/\.test\./.test(item.name)) files.push(path);
  }
  return files;
}

function literal(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

export function unmanagedImports(source, file = '<source>') {
  const ast = espree.parse(source, {
    ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'script' : 'module',
    ecmaFeatures: { globalReturn: file.endsWith('.cjs') }, loc: true, allowHashBang: true,
  });
  const hits = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportDeclaration' && directModule.test(literal(node.source) || '')) hits.push(node.loc.start.line);
    if (node.type === 'ImportExpression' && directModule.test(literal(node.source) || '')) hits.push(node.loc.start.line);
    if (node.type === 'CallExpression' && node.callee?.name === 'require'
      && directModule.test(literal(node.arguments?.[0]) || '')) hits.push(node.loc.start.line);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(ast);
  return hits;
}

export function scanTree(projectRoot = root) {
  const errors = [];
  const seenExceptions = new Set();
  for (const directory of ['src', 'electron', 'scripts', 'tools']) {
    for (const path of walk(join(projectRoot, directory))) {
      const file = relative(projectRoot, path).split(sep).join('/');
      let hits;
      try { hits = unmanagedImports(readFileSync(path, 'utf8'), file); }
      catch (error) { errors.push(`${file}: parser failure: ${error.message}`); continue; }
      if (DIRECT_IMPORT_EXCEPTIONS[file]) {
        if (hits.length === 0) errors.push(`${file}: stale direct-import exception`);
        seenExceptions.add(file);
      } else for (const line of hits) errors.push(`${file}:${line}: unmanaged node:child_process import`);
    }
  }
  for (const file of Object.keys(DIRECT_IMPORT_EXCEPTIONS)) {
    if (!seenExceptions.has(file)) errors.push(`${file}: missing reviewed exception`);
  }
  const runner = readFileSync(join(projectRoot, 'scripts/run-electron-node-test.mjs'), 'utf8');
  const preload = readFileSync(join(projectRoot, 'tests/helpers/production-queue-guard.mjs'), 'utf8');
  const packageJson = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  if (/require\(['"](?:node:)?child_process['"]\)/.test(packageJson.scripts?.postinstall || '')) {
    errors.push('package.json postinstall bypasses the shared launch authority');
  }
  if (!runner.includes('productionQueueGuardOption') || !runner.includes('NODE_OPTIONS:')) {
    errors.push('Electron test runner no longer propagates the preload to test descendants');
  }
  if (!preload.includes("from '../../src/managed-child-process.js'")) {
    errors.push('Electron test preload no longer installs the shared policy');
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = scanTree();
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log('[managed-child-process] all runtime imports use the shared authority; test descendants preload it');
}
