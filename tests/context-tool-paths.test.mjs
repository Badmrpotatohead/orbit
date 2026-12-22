import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  PROTECTED_CONTEXT_NAMES,
  contextToolHandoffNote,
  resolveContextToolPath,
} from '../src/context-tool-paths.js';

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-context-tool-paths-'));
}

function writeViaTool({ baseDir, name, content = 'content\n', append = false, protectedNames = [] }) {
  const target = resolveContextToolPath({ baseDir, name, protectedNames, toolName: 'test-tool' });
  if (target.error) return target;
  mkdirSync(dirname(target.path), { recursive: true });
  if (append) appendFileSync(target.path, content, 'utf8');
  else writeFileSync(target.path, content, 'utf8');
  return target;
}

test('orbit_write_context accepts subdirectory names and writes inside project context', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const result = writeViaTool({ baseDir: contextDir, name: 'handoffs/test-foo' });

    assert.equal(result.error, undefined);
    assert.equal(result.name, 'handoffs/test-foo');
    assert.equal(result.path, join(contextDir, 'handoffs', 'test-foo.md'));
    assert.equal(existsSync(join(contextDir, 'handoffs', 'test-foo.md')), true);
    assert.equal(existsSync(join(contextDir, 'test-foo.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_append_context accepts subdirectory names and auto-creates parents', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const result = writeViaTool({ baseDir: contextDir, name: 'handoffs/test-foo', content: 'first\n', append: true });
    writeViaTool({ baseDir: contextDir, name: 'handoffs/test-foo', content: 'second\n', append: true });

    assert.equal(result.error, undefined);
    assert.equal(readFileSync(join(contextDir, 'handoffs', 'test-foo.md'), 'utf8'), 'first\nsecond\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_write_global_context accepts subdirectory names in global context', () => {
  const root = makeRoot();
  try {
    const globalDir = join(root, 'global');
    const result = writeViaTool({ baseDir: globalDir, name: 'handoffs/test-foo' });

    assert.equal(result.error, undefined);
    assert.equal(result.path, join(globalDir, 'handoffs', 'test-foo.md'));
    assert.equal(existsSync(join(globalDir, 'handoffs', 'test-foo.md')), true);
    assert.equal(existsSync(join(globalDir, 'test-foo.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_append_global_context accepts nested global context names', () => {
  const root = makeRoot();
  try {
    const globalDir = join(root, 'global');
    const result = writeViaTool({ baseDir: globalDir, name: 'subdir/test', append: true });

    assert.equal(result.error, undefined);
    assert.equal(result.path, join(globalDir, 'subdir', 'test.md'));
    assert.equal(existsSync(join(globalDir, 'subdir', 'test.md')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('valid/path/file writes to nested subdirectories correctly', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const result = writeViaTool({ baseDir: contextDir, name: 'valid/path/file' });

    assert.equal(result.error, undefined);
    assert.equal(existsSync(join(contextDir, 'valid', 'path', 'file.md')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audits/test-audit writes under context/audits without flattening', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const result = writeViaTool({ baseDir: contextDir, name: 'audits/test-audit' });

    assert.equal(result.error, undefined);
    assert.equal(result.path, join(contextDir, 'audits', 'test-audit.md'));
    assert.equal(existsSync(join(contextDir, 'audits', 'test-audit.md')), true);
    assert.equal(existsSync(join(contextDir, 'test-audit.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dangerous names are rejected loudly before writing', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const cases = ['../escape', 'handoffs/../escape', '/abs/path', '.hidden', 'bad\\path', 'bad;path', 'bad:path', 'bad\0path'];

    for (const name of cases) {
      const result = writeViaTool({ baseDir: contextDir, name });
      assert.match(result.error, /Invalid name/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('protected context names are checked against basename after path resolution', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const result = resolveContextToolPath({
      baseDir: contextDir,
      name: 'handoffs/handoff-default',
      protectedNames: PROTECTED_CONTEXT_NAMES,
      toolName: 'orbit_write_context',
    });

    assert.match(result.error, /handoff-default\.md is a protected file/);
    assert.equal(existsSync(join(contextDir, 'handoffs', 'handoff-default.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('simple names and .md suffixes remain backward compatible', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'project', 'context');
    const simple = writeViaTool({ baseDir: contextDir, name: 'tech-stack' });
    const withMd = writeViaTool({ baseDir: contextDir, name: 'notes.md' });

    assert.equal(simple.path, join(contextDir, 'tech-stack.md'));
    assert.equal(withMd.path, join(contextDir, 'notes.md'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handoff raw-write hint fires for handoffs subdirectory names only', () => {
  assert.match(contextToolHandoffNote('handoffs/test-handoff'), /prefer orbit_handoff/);
  assert.equal(contextToolHandoffNote('audits/test-audit'), undefined);
});
