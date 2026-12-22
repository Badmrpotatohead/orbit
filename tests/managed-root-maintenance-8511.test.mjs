import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EMPTY_MANAGED_ROOT_MIN_AGE_MS,
  inspectDependencyPoolSpace,
  inspectEmptyManagedRoots,
  removeEmptyManagedRoots,
} from '../src/managed-root-maintenance.js';

const UUIDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
];

function oldEmptyRoot(base, uuid, hash = 'aaaaaaaaaaaaaaaaaaaaaaaa') {
  const root = join(base, uuid);
  mkdirSync(join(root, hash), { recursive: true });
  const old = new Date(Date.now() - EMPTY_MANAGED_ROOT_MIN_AGE_MS - 60_000);
  utimesSync(root, old, old);
  return root;
}

test('empty managed roots require age, emptiness, and absence from every reference set', () => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-empty-roots-8511-'));
  try {
    const candidate = oldEmptyRoot(base, UUIDS[0]);
    writeFileSync(join(candidate, 'aaaaaaaaaaaaaaaaaaaaaaaa', '.orbit-managed-root.json'), JSON.stringify({
      repositoryId: UUIDS[0], projectId: 'retired-fixture',
    }));
    const referenced = oldEmptyRoot(base, UUIDS[1]);
    const material = oldEmptyRoot(base, UUIDS[2]);
    writeFileSync(join(material, 'aaaaaaaaaaaaaaaaaaaaaaaa', 'keep.txt'), 'keep');
    const future = () => Date.now() + EMPTY_MANAGED_ROOT_MIN_AGE_MS + 60_000;
    const snapshot = inspectEmptyManagedRoots({ baseDirectories: [base], referencedPaths: [join(referenced, 'cccccccccccccccccccccccc')], now: future });
    assert.deepEqual(snapshot.candidates.map(row => row.path), [candidate]);
    const removal = removeEmptyManagedRoots({ paths: [candidate, referenced, material], baseDirectories: [base],
      referencedPaths: [join(referenced, 'cccccccccccccccccccccccc')], now: future });
    assert.equal(removal.removed, 1);
    assert.equal(removal.kept, 2);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('dependency-pool inventory counts slots and uses link-safe allocation measurements', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-pool-space-8511-'));
  try {
    const pool = join(root, '.worktrees', 'dependency-pool');
    mkdirSync(join(pool, 'slot-1'), { recursive: true });
    mkdirSync(join(pool, 'slot-2'), { recursive: true });
    const result = await inspectDependencyPoolSpace({ projectRoot: root, measure: async paths => {
      assert.deepEqual(paths, [pool]);
      return [{ path: pool, logicalBytes: 300, reclaimableBytes: 120, error: null }];
    } });
    assert.equal(result.slots, 2);
    assert.equal(result.logicalBytes, 300);
    assert.equal(result.reclaimableBytes, 120);
    assert.match(result.measurementNote, /link destinations/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
