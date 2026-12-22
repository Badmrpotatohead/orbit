import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const scriptPath = fileURLToPath(new URL('./version.mjs', import.meta.url));
const projectRoot = dirname(dirname(scriptPath));

function makePackage(version) {
  return { name: 'orbit', version, private: true };
}

function makeLock(version) {
  return {
    name: 'orbit',
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'orbit',
        version,
        dependencies: { fixture: '^1.0.0' },
      },
      'node_modules/fixture': {
        version: '1.2.3',
        resolved: 'https://registry.npmjs.org/fixture/-/fixture-1.2.3.tgz',
      },
    },
  };
}

function createFixture({ version = '1.2.3', lockText, includeLock = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-version-test-'));
  const scriptsDir = join(root, 'scripts');
  mkdirSync(scriptsDir);
  copyFileSync(scriptPath, join(scriptsDir, 'version.mjs'));
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(makePackage(version), null, 2)}\n`);
  if (includeLock) {
    writeFileSync(join(root, 'package-lock.json'), lockText ?? `${JSON.stringify(makeLock(version), null, 4)}\n`);
  }
  return root;
}

function runVersion(root, ...args) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'version.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function withFixture(options, callback) {
  const root = createFixture(options);
  try {
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function pathFor(parent, key) {
  if (key === '') return `${parent}[""]`;
  return parent ? `${parent}.${key}` : key;
}

function changedPaths(before, after, parent = '') {
  const beforeObject = before !== null && typeof before === 'object';
  const afterObject = after !== null && typeof after === 'object';
  if (!beforeObject || !afterObject) return Object.is(before, after) ? [] : [parent];

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes = [];
  for (const key of keys) {
    const path = pathFor(parent, key);
    if (!(key in before) || !(key in after)) changes.push(path);
    else changes.push(...changedPaths(before[key], after[key], path));
  }
  return changes;
}

test('set updates package.json and both lockfile version fields', () => {
  withFixture({}, (root) => {
    const result = runVersion(root, 'set', '1.2.4');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.2.4');
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, '1.2.4');
    assert.equal(lock.packages[''].version, '1.2.4');
    assert.match(result.stdout, /\[version\] package-lock\.json 1\.2\.3 -> 1\.2\.4/);
  });
});

test('set changes exactly the two lockfile version fields', () => {
  withFixture({}, (root) => {
    const lockPath = join(root, 'package-lock.json');
    const before = JSON.parse(readFileSync(lockPath, 'utf8'));
    const result = runVersion(root, 'set', '1.2.4');
    assert.equal(result.status, 0, result.stderr);
    const after = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.deepEqual(changedPaths(before, after).sort(), ['packages[""].version', 'version'].sort());
  });
});

test('set preserves lockfile indentation, line endings, and trailing newline', () => {
  for (const { indentation, lineEnding, trailingNewline } of [
    { indentation: '  ', lineEnding: '\r\n', trailingNewline: true },
    { indentation: '\t', lineEnding: '\n', trailingNewline: false },
  ]) {
    const lockText = JSON.stringify(makeLock('1.2.3'), null, indentation).replace(/\n/g, lineEnding)
      + (trailingNewline ? lineEnding : '');
    withFixture({ lockText }, (root) => {
      const result = runVersion(root, 'set', '1.2.4');
      assert.equal(result.status, 0, result.stderr);
      const after = readFileSync(join(root, 'package-lock.json'), 'utf8');
      assert.equal(after.match(/^[ \t]+(?=")/m)[0], indentation);
      assert.equal(after.endsWith(lineEnding), trailingNewline);
      if (lineEnding === '\r\n') assert.match(after, /\r\n/);
    });
  }
});

test('set succeeds without package-lock.json', () => {
  withFixture({ includeLock: false }, (root) => {
    const result = runVersion(root, 'set', '1.2.4');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.2.4');
    assert.equal(existsSync(join(root, 'package-lock.json')), false);
  });
});

test('current and next retain their no-newline output', () => {
  withFixture({}, (root) => {
    const current = runVersion(root, 'current');
    assert.equal(current.status, 0, current.stderr);
    assert.equal(current.stdout, '1.2.3');
    const next = runVersion(root, 'next');
    assert.equal(next.status, 0, next.stderr);
    assert.equal(next.stdout, '1.2.4');
  });
});

test('real package manifests have the same version', () => {
  const packageVersion = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')).version;
  const lockVersion = JSON.parse(readFileSync(join(projectRoot, 'package-lock.json'), 'utf8')).version;
  assert.equal(packageVersion, lockVersion);
});
