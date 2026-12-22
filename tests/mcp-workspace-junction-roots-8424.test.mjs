// #8424 — a read through a junction alias must match an allowed root registered
// under the other spelling of the same folder.
//
// On Windows, C:\Sivants Projects is a junction to the D: volume root. Node's
// JS realpathSync leaves that junction unresolved, so a root registered as
// C:\Sivants Projects\<app> and a read of the physical project directory never compared equal and
// orbit_read_file answered "Access denied" for a folder Orbit itself serves.
// The check now uses the OS-native realpath on both sides.

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { isPathAllowedByRoots, resolveExistingReadPathByRoots } from '../src/mcp-workspace-roots.js';

// Only meaningful where the JS and native resolvers disagree about a path,
// which is the junction-to-volume-GUID shape on this machine. Elsewhere the
// same assertions hold trivially, so the test skips rather than pretending.
const JUNCTION_ROOT = 'C:\\Sivants Projects';
const junctionPresent = process.platform === 'win32'
  && existsSync(JUNCTION_ROOT)
  && realpathSync(JUNCTION_ROOT) !== realpathSync.native(JUNCTION_ROOT);

test('root registered under the junction allows the same file by its real drive path', { skip: !junctionPresent }, () => {
  const nativeRoot = realpathSync.native(JUNCTION_ROOT);
  const dir = mkdtempSync(join(nativeRoot, 'junction-read-8424-'));
  try {
    mkdirSync(join(dir, 'app'));
    writeFileSync(join(dir, 'app', 'a.txt'), 'x');
    const viaJunction = join(JUNCTION_ROOT, dir.slice(nativeRoot.length).replace(/^[\\/]+/, ''), 'app');
    const viaDrive = join(dir, 'app', 'a.txt');
    const roots = [{ path: viaJunction, kind: 'project' }];

    assert.equal(isPathAllowedByRoots(viaDrive, roots), true);
    const resolved = resolveExistingReadPathByRoots(viaDrive, roots);
    assert.equal(resolved.root.path, viaJunction);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a sibling outside the junction-registered root is still refused', { skip: !junctionPresent }, () => {
  const nativeRoot = realpathSync.native(JUNCTION_ROOT);
  const dir = mkdtempSync(join(nativeRoot, 'junction-read-8424-'));
  try {
    mkdirSync(join(dir, 'app'));
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 'b.txt'), 'x');
    const viaJunction = join(JUNCTION_ROOT, dir.slice(nativeRoot.length).replace(/^[\\/]+/, ''), 'app');
    assert.equal(isPathAllowedByRoots(join(dir, 'other', 'b.txt'), [{ path: viaJunction }]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmpdir sanity: resolver still works on an ordinary folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'read-roots-8424-'));
  try {
    writeFileSync(join(dir, 'f.txt'), 'x');
    assert.equal(isPathAllowedByRoots(join(dir, 'f.txt'), [{ path: dir }]), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
