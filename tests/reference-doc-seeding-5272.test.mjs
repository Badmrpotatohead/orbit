import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seedProjectReferenceDoc } from '../src/reference-doc.js';

const TMP = join('C:\\Sivants Projects\\Orbit', '.tmp-reference-doc-seeding-5272');

function resetDir(name) {
  const dir = join(TMP, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

test.after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

test('seedProjectReferenceDoc preserves an existing reference delta on retry', () => {
  const projectPath = resetDir('retry');
  const first = seedProjectReferenceDoc(projectPath, 'Retry Project', { date: new Date('2026-07-15T00:00:00.000Z') });
  const original = readFileSync(first.path, 'utf8');

  const second = seedProjectReferenceDoc(projectPath, 'Retry Project', { date: new Date('2030-01-01T00:00:00.000Z') });

  assert.deepEqual(second, first);
  assert.equal(readFileSync(second.path, 'utf8'), original);
  assert.equal(first.relativePath, 'context/core/retry-project-reference-delta.md');
  assert.match(original, /Reference - Delta Log/);
});

test('seedProjectReferenceDoc does not treat a directory at the target path as success', () => {
  const projectPath = resetDir('invalid-target');
  const contextDir = join(projectPath, 'context', 'core');
  mkdirSync(contextDir, { recursive: true });
  mkdirSync(join(contextDir, 'invalid-target-reference-delta.md'));

  assert.throws(
    () => seedProjectReferenceDoc(projectPath, 'Invalid Target'),
    (error) => error?.code === 'EEXIST',
  );
});
