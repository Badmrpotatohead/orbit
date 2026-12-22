// Regression: files listed in build.asarUnpack are run by a plain `node`
// (NODE_OPTIONS preloads, MCP bridges, report and browser helpers), which cannot
// read inside app.asar. Unpacking an entry is not enough: every module it loads
// through a relative require/import must be unpacked too, or the packaged copy
// fails with MODULE_NOT_FOUND while working from source.
//
// Observed on 2.163.64 (Windows): agent-browser-preload.cjs is put in
// NODE_OPTIONS for every Node descendant of a run, and it requires
// ./managed-child-process.cjs, which stayed inside the archive. Every Node child
// of the run died, including Orbit's own commit-msg hook and deliver-report.mjs.
// The closure grows over time (git-execution-contract.cjs was added after that
// release), so this walks it instead of listing files by hand.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, posix } from 'node:path';

import {
  AGENT_BROWSER_PRELOAD_PATH,
  MANAGED_CHILD_PROCESS_PRELOAD_PATH,
} from '../src/agent-browser-runtime.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const unpack = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).build?.asarUnpack || [];
const RELATIVE_SPECIFIER = /(?:require\(\s*|from\s+|import\s*(?:\(\s*)?)['"](\.{1,2}\/[^'"]+)['"]/g;
const SCRIPT_EXTENSIONS = /\.(?:c|m)?js$/;

function filesUnder(relativeDirectory) {
  const absoluteDirectory = join(repoRoot, relativeDirectory);
  if (!existsSync(absoluteDirectory)) return [];
  const files = [];
  const pending = [relativeDirectory];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of readdirSync(join(repoRoot, directory), { withFileTypes: true })) {
      const child = `${directory}/${entry.name}`;
      if (entry.isDirectory()) pending.push(child);
      else if (entry.isFile()) files.push(child);
    }
  }
  return files;
}

// electron-builder accepts glob patterns in asarUnpack. Translate the glob
// forms used by its config (*, **, and ?) so roots and reached files are
// checked against the same patterns rather than only exact path entries.
function unpackPatternMatches(pattern, file) {
  const normalizedPattern = pattern.replaceAll('\\', '/').replace(/\/$/, '');
  const normalizedFile = file.replaceAll('\\', '/');
  let expression = '^';
  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const character = normalizedPattern[index];
    if (character === '*' && normalizedPattern[index + 1] === '*') {
      index += 1;
      if (normalizedPattern[index + 1] === '/') {
        index += 1;
        expression += '(?:.*/)?';
      } else {
        expression += '.*';
      }
    } else if (character === '*') {
      expression += '[^/]*';
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${expression}$`).test(normalizedFile)
    || normalizedFile.startsWith(`${normalizedPattern}/`);
}

function isUnpacked(file) {
  return unpack.some(pattern => unpackPatternMatches(pattern, file));
}

function resolveRelativeImport(file, specifier) {
  const target = posix.normalize(posix.join(posix.dirname(file), specifier));
  const candidates = [target, ...['.js', '.cjs', '.mjs', '.json'].map(extension => `${target}${extension}`)];
  for (const candidate of candidates) {
    if (existsSync(join(repoRoot, candidate)) && statSync(join(repoRoot, candidate)).isFile()) return candidate;
  }
  for (const indexName of ['index.js', 'index.cjs', 'index.mjs', 'index.json']) {
    const candidate = posix.join(target, indexName);
    if (existsSync(join(repoRoot, candidate)) && statSync(join(repoRoot, candidate)).isFile()) return candidate;
  }
  return target;
}

function relativeImportClosure(roots) {
  const reachedBy = new Map();
  const queue = roots.map(file => [file, null]);
  while (queue.length) {
    const [file, parent] = queue.shift();
    if (reachedBy.has(file)) continue;
    reachedBy.set(file, parent);
    const source = readFileSync(join(repoRoot, file), 'utf8');
    for (const match of source.matchAll(RELATIVE_SPECIFIER)) {
      const target = resolveRelativeImport(file, match[1]);
      assert.ok(existsSync(join(repoRoot, target)), `${file} loads ${match[1]}, which does not exist`);
      queue.push([target, file]);
    }
  }
  return reachedBy;
}

test('every module loaded by an unpacked script is unpacked too', () => {
  const projectScripts = [...filesUnder('src'), ...filesUnder('scripts')]
    .filter(file => SCRIPT_EXTENSIONS.test(file));
  const roots = projectScripts.filter(isUnpacked);
  assert.ok(roots.includes('src/agent-browser-preload.cjs'));
  const missing = [...relativeImportClosure(roots)]
    .filter(([file]) => !file.startsWith('node_modules/') && !file.startsWith('../') && !isUnpacked(file))
    .map(([file, parent]) => `${file} (loaded by ${parent})`);
  assert.deepEqual(missing, [], 'add these to build.asarUnpack');
});

test('NODE_OPTIONS preloads point at files packaging unpacks', () => {
  for (const preload of [AGENT_BROWSER_PRELOAD_PATH, MANAGED_CHILD_PROCESS_PRELOAD_PATH]) {
    const entry = `src/${basename(preload)}`;
    assert.ok(unpack.includes(entry), `${entry} is preloaded through NODE_OPTIONS and must be in build.asarUnpack`);
  }
});
