// Dispatch reported package.json as the current release version. That file is
// only ever bumped inside the detached build worktree, so it read 2.163.29 while
// 2.163.34 was already shipped — Dispatch offered 2.163.30 as "next" and the
// operator had to correct it by hand on every release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { higherSemver, currentReleaseVersion } from '../src/routes/release.js';

function projectWithPackageVersion(version) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-version-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', version }, null, 2));
  return root;
}

/** Minimal stand-in for the queue database's builds table. */
function dbWithBuildVersions(rows) {
  return {
    prepare() {
      return { all: () => rows.map((version) => ({ version })) };
    },
  };
}

test('higherSemver compares components numerically, not as text', () => {
  assert.equal(higherSemver('2.163.9', '2.163.10'), '2.163.10');
  assert.equal(higherSemver('2.163.34', '2.163.29'), '2.163.34');
  assert.equal(higherSemver('3.0.0', '2.999.999'), '3.0.0');
  assert.equal(higherSemver('1.2.3', '1.2.3'), '1.2.3');
});

test('higherSemver ignores a missing or malformed side', () => {
  assert.equal(higherSemver(null, '1.2.3'), '1.2.3');
  assert.equal(higherSemver('1.2.3', null), '1.2.3');
  assert.equal(higherSemver('1.2.3', 'not-a-version'), '1.2.3');
  assert.equal(higherSemver(undefined, undefined), null);
});

test('the shipped release wins over the stale package.json version', () => {
  const root = projectWithPackageVersion('2.163.29');
  try {
    const version = currentReleaseVersion({
      projectRoot: root,
      project: 'orbit',
      db: dbWithBuildVersions(['2.163.27', '2.163.34', '2.163.32']),
    });
    assert.equal(version, '2.163.34', 'Dispatch must not offer a version that is already released');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a leading v on a recorded build version is tolerated', () => {
  const root = projectWithPackageVersion('2.163.29');
  try {
    assert.equal(
      currentReleaseVersion({ projectRoot: root, project: 'orbit', db: dbWithBuildVersions(['v2.163.34']) }),
      '2.163.34',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a project that has never built falls back to package.json', () => {
  const root = projectWithPackageVersion('0.1.0');
  try {
    assert.equal(
      currentReleaseVersion({ projectRoot: root, project: 'fresh', db: dbWithBuildVersions([]) }),
      '0.1.0',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable database does not break the read; package.json still answers', () => {
  const root = projectWithPackageVersion('2.163.29');
  const brokenDb = { prepare() { throw new Error('database is locked'); } };
  try {
    assert.equal(currentReleaseVersion({ projectRoot: root, project: 'orbit', db: brokenDb }), '2.163.29');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
