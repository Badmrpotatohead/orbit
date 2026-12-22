import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { getContextFile, listContextFiles } from '../src/context.js';

function makeContextTree() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-context-files-'));
  const contextDir = join(root, 'project', 'context');
  mkdirSync(join(contextDir, 'audits'), { recursive: true });
  mkdirSync(join(contextDir, 'design-references'), { recursive: true });
  writeFileSync(join(contextDir, 'orbit-workflow.md'), 'root context\n', 'utf8');
  writeFileSync(join(contextDir, 'audits', 'audit-2277-depends-on.md'), 'audit context\n', 'utf8');
  writeFileSync(join(contextDir, 'design-references', 'vault.md'), 'design context\n', 'utf8');
  return { root, contextDir };
}

test('getContextFile reads nested context files', () => {
  const { root, contextDir } = makeContextTree();
  try {
    const file = getContextFile(contextDir, 'audits/audit-2277-depends-on');
    const withSuffix = getContextFile(contextDir, 'audits/audit-2277-depends-on.md');
    assert.equal(file?.content, 'audit context\n');
    assert.equal(file?.title, 'Audit 2277 Depends On');
    assert.equal(withSuffix?.content, 'audit context\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getContextFile rejects traversal outside context', () => {
  const { root, contextDir } = makeContextTree();
  try {
    const file = getContextFile(contextDir, '../server.js');
    assert.equal(file, null);
    assert.equal(existsSync(join(contextDir, '../server.js.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listContextFiles remains flat by default and supports subdirectories and recursion', () => {
  const { root, contextDir } = makeContextTree();
  try {
    const flat = listContextFiles(contextDir);
    assert.deepEqual(flat.map((file) => file.filename), ['orbit-workflow.md']);

    const audits = listContextFiles(contextDir, { subdirectory: 'audits' });
    assert.deepEqual(audits.map((file) => file.filename), ['audits/audit-2277-depends-on.md']);
    assert.deepEqual(audits.map((file) => file.name), ['audits/audit-2277-depends-on']);

    const recursive = listContextFiles(contextDir, { recursive: true });
    assert.deepEqual(recursive.map((file) => file.filename), [
      'audits/audit-2277-depends-on.md',
      'design-references/vault.md',
      'orbit-workflow.md',
    ]);
    assert.deepEqual(recursive.map((file) => file.name), [
      'audits/audit-2277-depends-on',
      'design-references/vault',
      'orbit-workflow',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
