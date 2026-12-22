import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_TREE_DELETE_REFUSAL_CODE,
  assertNotCanonicalTree,
  canonicalTreeDeleteQuarantineDirectory,
  containedDeleteTarget,
  removeRunOrPoolTree,
} from '../src/worktree-delete-containment.js';

const roots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-delete-containment-'));
  roots.push(root);
  const projectRoot = join(root, 'project');
  const canonicalDependencies = join(projectRoot, 'node_modules');
  mkdirSync(join(canonicalDependencies, 'sentinel'), { recursive: true });
  writeFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'canonical survives\n', 'utf8');
  return { root, projectRoot, canonicalDependencies };
}

function linkDirectory(target, linkPath) {
  mkdirSync(resolve(linkPath, '..'), { recursive: true });
  try { symlinkSync(target, linkPath, 'junction'); }
  catch { symlinkSync(target, linkPath, 'dir'); }
}

function refusalRecords(projectRoot) {
  const directory = canonicalTreeDeleteQuarantineDirectory(projectRoot);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).map(name => JSON.parse(readFileSync(join(directory, name), 'utf8')));
}

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('Prompt #7033: every guarded run/pool delete operation refuses a junction into canonical node_modules', () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const operations = [
    'dependency-pool-slot-rebuild',
    'linked-dependency-partial-mirror-cleanup',
    'antigravity-stale-scaffold-cleanup',
    'antigravity-stale-scaffold-cleanup-async',
    'integration-stale-worktree-cleanup',
  ];

  for (const operation of operations) {
    const target = join(root, `target-${operation}`);
    linkDirectory(canonicalDependencies, target);
    assert.throws(
      () => removeRunOrPoolTree(target, projectRoot, { recursive: true, force: true }, operation),
      error => error?.code === CANONICAL_TREE_DELETE_REFUSAL_CODE
        && error.resolvedPath === resolve(canonicalDependencies)
        && error.reason === 'resolved-target-inside-canonical-dependency-tree'
        && Boolean(error.quarantineRecord),
    );
    assert.equal(existsSync(target), true, `${operation} must retain the junction`);
    assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
  }

  const records = refusalRecords(projectRoot);
  assert.deepEqual(
    records.map(record => record.operation).sort(),
    operations.slice().sort(),
  );
  assert.ok(records.every(record => record.disposition === 'retained-in-place'));
  assert.ok(records.every(record => record.projectRoot === resolve(projectRoot)));
  assert.ok(records.every(record => record.attemptedTarget === record.attemptedPath));
  assert.ok(records.every(record => record.resolvedTarget === record.resolvedPath));
  assert.ok(records.every(record => record.caller === record.operation));
  assert.ok(records.every(record => record.callerContext === record.operation));
  assert.ok(records.every(record => record.context?.operation === record.operation));
  assert.ok(records.every(record => record.reason === 'resolved-target-inside-canonical-dependency-tree'));
  assert.ok(records.every(record => record.destination === null));
});

test('Prompt #7033: the guard refuses exact and nested canonical dependency paths without a canary', () => {
  const { projectRoot, canonicalDependencies } = fixture();
  const canaryThatDoesNotExist = join(canonicalDependencies, '.orbit-deps-integrity');
  assert.equal(existsSync(canaryThatDoesNotExist), false);

  assert.throws(
    () => assertNotCanonicalTree(canonicalDependencies, projectRoot, { operation: 'exact-path-proof' }),
    { code: CANONICAL_TREE_DELETE_REFUSAL_CODE },
  );
  assert.throws(
    () => assertNotCanonicalTree(join(canonicalDependencies, 'sentinel'), projectRoot, { operation: 'nested-path-proof' }),
    { code: CANONICAL_TREE_DELETE_REFUSAL_CODE },
  );
  if (process.platform === 'win32') {
    assert.throws(
      () => assertNotCanonicalTree(canonicalDependencies.toUpperCase(), projectRoot, { operation: 'case-folded-path-proof' }),
      { code: CANONICAL_TREE_DELETE_REFUSAL_CODE },
    );
  }
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
});

test('Prompt #7033: a genuinely private worktree node_modules deletes normally', () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const privateDependencies = join(root, 'pool-slot', 'node_modules');
  mkdirSync(join(privateDependencies, 'private-package'), { recursive: true });
  writeFileSync(join(privateDependencies, 'private-package', 'index.js'), 'private\n', 'utf8');

  assert.equal(assertNotCanonicalTree(privateDependencies, projectRoot), resolve(privateDependencies));
  assert.equal(existsSync(join(privateDependencies, 'private-package', 'index.js')), true, 'the guard never deletes');
  removeRunOrPoolTree(
    privateDependencies,
    projectRoot,
    { recursive: true, force: true },
    'dependency-pool-slot-rebuild',
  );

  assert.equal(existsSync(privateDependencies), false);
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
  assert.deepEqual(refusalRecords(projectRoot), []);
});

test('Prompt #7033: an already-detached dependency path is a safe no-op', () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const absentTarget = join(root, 'pool-slot', 'node_modules');

  assert.equal(removeRunOrPoolTree(
    absentTarget,
    projectRoot,
    { recursive: true, force: true },
    'dependency-pool-slot-rebuild',
  ), false);

  assert.equal(existsSync(absentTarget), false);
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
  assert.deepEqual(refusalRecords(projectRoot), []);
});

test('Prompt #7033: a private tree remains deletable when canonical node_modules is absent', () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  rmSync(canonicalDependencies, { recursive: true, force: true });
  const privateDependencies = join(root, 'pool-slot', 'node_modules');
  mkdirSync(privateDependencies, { recursive: true });
  writeFileSync(join(privateDependencies, 'private.txt'), 'private\n', 'utf8');

  assert.equal(removeRunOrPoolTree(
    privateDependencies,
    projectRoot,
    { recursive: true, force: true },
    'dependency-pool-slot-rebuild',
  ), true);
  assert.equal(existsSync(privateDependencies), false);
  assert.deepEqual(refusalRecords(projectRoot), []);
});

test('contained deletion accepts a registration path through another physical root alias', () => {
  const { root } = fixture();
  const physicalRoot = join(root, 'physical');
  const aliasParent = join(root, 'alias');
  const physicalSlot = join(physicalRoot, 'slot');
  const allowedRoot = join(aliasParent, 'slot');
  const registrationPath = join(physicalSlot, '.orbit', 'tmp', 'session');
  mkdirSync(registrationPath, { recursive: true });
  linkDirectory(physicalRoot, aliasParent);

  assert.equal(containedDeleteTarget(registrationPath, allowedRoot), resolve(registrationPath));
  assert.equal(existsSync(registrationPath), true);
});

test('Prompt #7033: all recursive run/pool cleanup sites route through the shared guard', () => {
  const sites = [
    ['src/worktree-run-isolation.js', /removeRunOrPoolTree(?:Async)?\(\s*dependencyPath,\s*projectRoot,[\s\S]*?'dependency-pool-slot-rebuild'/],
    ['src/worktree-linked-dependencies.js', /removeRunOrPoolTree\(\s*target,\s*root,[\s\S]*?'linked-dependency-partial-mirror-cleanup'/],
    ['src/antigravity-isolation.js', /removeRunOrPoolTree\(\s*worktreePath,\s*canonicalRoot,[\s\S]*?'antigravity-stale-scaffold-cleanup'/],
    ['src/worktree-run-integration.js', /removeRunOrPoolTree(?:Async)?\(\s*worktreePath,\s*projectRoot,[\s\S]*?'integration-stale-worktree-cleanup'/],
  ];
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const [file, guardedCall] of sites) {
    const source = readFileSync(join(repositoryRoot, file), 'utf8');
    assert.match(source, /from '\.\/worktree-delete-containment\.js'/);
    assert.match(source, guardedCall);
  }
  const antigravitySource = readFileSync(join(repositoryRoot, 'src/antigravity-isolation.js'), 'utf8');
  assert.match(antigravitySource, /assertNotCanonicalTree\(worktreePath, canonicalRoot, \{ operation: 'antigravity-stale-scaffold-cleanup-async' \}\)/);
});
