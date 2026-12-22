// Dependency-pool slot rebuild deleted ~687 packages with a synchronous
// recursive rmSync on Orbit's server thread (freeze captures 2026-10-01
// 19:13Z / 21:17Z, event-loop holds of 15.7 s and 19.9 s). The delete now runs
// in a helper process started by the scan executor worker. These tests pin:
//   - the server-thread API delegates and never deletes in-process,
//   - containment still refuses before any helper is started,
//   - a refusal raised by the helper keeps its identity,
//   - a real removal completes while the event loop keeps ticking and
//     process.noAsar on this thread is never flipped,
//   - the rebuild and integration call sites use the async path.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_TREE_DELETE_REFUSAL_CODE,
  RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER,
  canonicalTreeDeleteQuarantineDirectory,
  removeRunOrPoolTreeAsync,
} from '../src/worktree-delete-containment.js';
import { resetScanExecutorForTests } from '../src/scan-executor.js';
import { dependencySourceFingerprintAtCommit, defaultRunGit } from '../src/worktree-run-isolation.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const roots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-tree-remove-'));
  roots.push(root);
  const projectRoot = join(root, 'project');
  const canonicalDependencies = join(projectRoot, 'node_modules');
  mkdirSync(join(canonicalDependencies, 'sentinel'), { recursive: true });
  writeFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'canonical survives\n', 'utf8');
  return { root, projectRoot, canonicalDependencies };
}

function populateTree(target, { directories = 40, filesPerDirectory = 60 } = {}) {
  for (let d = 0; d < directories; d += 1) {
    const directory = join(target, `pkg-${d}`, 'lib');
    mkdirSync(directory, { recursive: true });
    for (let f = 0; f < filesPerDirectory; f += 1) writeFileSync(join(directory, `f${f}.js`), `module.exports = ${f};\n`);
  }
  // A plain file with an .asar name, the shape that broke the in-process walk.
  mkdirSync(join(target, 'electron', 'dist', 'resources'), { recursive: true });
  writeFileSync(join(target, 'electron', 'dist', 'resources', 'default_app.asar'), 'not an archive\n');
}

function linkDirectory(target, linkPath) {
  mkdirSync(resolve(linkPath, '..'), { recursive: true });
  try { symlinkSync(target, linkPath, 'junction'); } catch { symlinkSync(target, linkPath, 'dir'); }
}

function refusalRecords(projectRoot) {
  const directory = canonicalTreeDeleteQuarantineDirectory(projectRoot);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).map(name => JSON.parse(readFileSync(join(directory, name), 'utf8')));
}

function envelope(value) {
  return { status: value.ok ? 0 : 1, stdout: `${RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER}${JSON.stringify(value)}\n`, stderr: '', error: null };
}

test.after(async () => {
  await resetScanExecutorForTests();
});

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('the server-thread API delegates the delete and never removes the tree in-process', async () => {
  const { root, projectRoot } = fixture();
  const target = join(root, 'pool-slot', 'node_modules');
  populateTree(target, { directories: 2, filesPerDirectory: 3 });
  const submitted = [];
  const removed = await removeRunOrPoolTreeAsync(
    target, projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }, 'dependency-pool-slot-rebuild',
    { runTask: async (name, payload) => { submitted.push({ name, payload }); return envelope({ ok: true, removed: true }); } },
  );
  assert.equal(removed, true);
  assert.equal(existsSync(join(target, 'pkg-0', 'lib', 'f0.js')), true, 'only the helper may delete');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].name, 'run-or-pool-tree-remove');
  assert.equal(submitted[0].payload.targetPath, resolve(target));
  assert.equal(submitted[0].payload.projectRoot, resolve(projectRoot));
  assert.equal(submitted[0].payload.operation, 'dependency-pool-slot-rebuild');
  assert.deepEqual(submitted[0].payload.options, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  assert.match(submitted[0].payload.helperPath, /worktree-tree-remove-helper\.js$/);
});

test('containment refuses before any helper is submitted and records the refusal once', async () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const target = join(root, 'pool-slot', 'node_modules');
  linkDirectory(canonicalDependencies, target);
  let submissions = 0;
  await assert.rejects(
    removeRunOrPoolTreeAsync(target, projectRoot, { recursive: true, force: true }, 'dependency-pool-slot-rebuild', {
      runTask: async () => { submissions += 1; return envelope({ ok: true, removed: true }); },
    }),
    error => error?.code === CANONICAL_TREE_DELETE_REFUSAL_CODE && error.resolvedPath === resolve(canonicalDependencies),
  );
  assert.equal(submissions, 0);
  assert.equal(existsSync(target), true);
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
  assert.equal(refusalRecords(projectRoot).length, 1);
});

test('an absent target is a no-op that starts no helper', async () => {
  const { root, projectRoot } = fixture();
  let submissions = 0;
  const removed = await removeRunOrPoolTreeAsync(join(root, 'missing', 'node_modules'), projectRoot, { recursive: true, force: true }, 'dependency-pool-slot-rebuild', {
    runTask: async () => { submissions += 1; return envelope({ ok: true, removed: true }); },
  });
  assert.equal(removed, false);
  assert.equal(submissions, 0);
});

test('a refusal raised inside the helper keeps the canonical-tree refusal identity', async () => {
  const { root, projectRoot } = fixture();
  const target = join(root, 'pool-slot', 'node_modules');
  mkdirSync(target, { recursive: true });
  await assert.rejects(
    removeRunOrPoolTreeAsync(target, projectRoot, { recursive: true, force: true }, 'dependency-pool-slot-rebuild', {
      runTask: async () => envelope({
        ok: false,
        error: {
          message: 'Refusing dependency-pool-slot-rebuild', code: CANONICAL_TREE_DELETE_REFUSAL_CODE,
          resolvedPath: 'X', reason: 'resolved-target-inside-canonical-dependency-tree', quarantineRecord: 'R',
        },
      }),
    }),
    error => error?.code === CANONICAL_TREE_DELETE_REFUSAL_CODE
      && error.reason === 'resolved-target-inside-canonical-dependency-tree'
      && error.quarantineRecord === 'R',
  );
  await assert.rejects(
    removeRunOrPoolTreeAsync(target, projectRoot, { recursive: true, force: true }, 'dependency-pool-slot-rebuild', {
      runTask: async () => ({ status: -1, stdout: '', stderr: '', error: { code: 'ETIMEDOUT', message: 'scan helper timed out after 120000ms' } }),
    }),
    /run\/pool tree removal helper failed: scan helper timed out/,
  );
});

test('the helper process itself refuses a junction into canonical node_modules', async () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const target = join(root, 'pool-slot', 'node_modules');
  linkDirectory(canonicalDependencies, target);
  const helper = join(repositoryRoot, 'src', 'worktree-tree-remove-helper.js');
  const result = spawnSync(process.execPath, [helper, target, projectRoot, 'dependency-pool-slot-rebuild', '{"recursive":true,"force":true}'], {
    encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
  });
  assert.equal(result.status, 1, result.stderr);
  const line = result.stdout.split(/\r?\n/).find(value => value.startsWith(RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER));
  const parsed = JSON.parse(line.slice(RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER.length));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, CANONICAL_TREE_DELETE_REFUSAL_CODE);
  assert.equal(existsSync(target), true);
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
});

test('a real tree is removed by the scan-executor helper while the event loop keeps ticking', async () => {
  const { root, projectRoot, canonicalDependencies } = fixture();
  const target = join(root, 'pool-slot', 'node_modules');
  populateTree(target);
  const noAsarBefore = process.noAsar;
  let ticks = 0;
  let maxGapMs = 0;
  let sawNoAsar = false;
  let last = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    ticks += 1;
    if (process.noAsar === true) sawNoAsar = true;
  }, 5);
  let removed;
  try {
    removed = await removeRunOrPoolTreeAsync(
      target, projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }, 'dependency-pool-slot-rebuild',
    );
  } finally {
    clearInterval(interval);
  }
  assert.equal(removed, true);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(join(canonicalDependencies, 'sentinel', 'keep.txt'), 'utf8'), 'canonical survives\n');
  assert.ok(ticks >= 3, `the event loop must keep running during removal (ticks=${ticks})`);
  // Generous bound: the work is a child process; this thread only exchanges messages.
  assert.ok(maxGapMs < 1_000, `server thread blocked ${Math.round(maxGapMs)} ms during removal`);
  assert.equal(sawNoAsar, false, 'process.noAsar must never be flipped on this thread');
  assert.equal(process.noAsar, noAsarBefore);
});

test('rebuild and integration cleanup use the off-thread removal; no in-process asar toggle remains there', () => {
  const isolation = readFileSync(join(repositoryRoot, 'src/worktree-run-isolation.js'), 'utf8');
  const integration = readFileSync(join(repositoryRoot, 'src/worktree-run-integration.js'), 'utf8');
  assert.match(isolation, /await removeRunOrPoolTreeAsync\(\s*dependencyPath,\s*projectRoot,[\s\S]*?'dependency-pool-slot-rebuild'/);
  assert.match(integration, /await removeRunOrPoolTreeAsync\(\s*worktreePath,\s*projectRoot,[\s\S]*?'integration-stale-worktree-cleanup'/);
  for (const source of [isolation, integration]) {
    assert.doesNotMatch(source, /\bremoveRunOrPoolTree\(/, 'no synchronous recursive run/pool delete on the server thread');
    assert.doesNotMatch(source, /\bwithoutAsar\(/);
  }
});

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

test('dependency source fingerprint hashes the manifests even when the tree listing exceeds the 64KB output clamp', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-dep-source-fp-'));
  roots.push(root);
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  // Paths that sort before package.json push the manifest past 64KB of
  // ls-tree output, as orbit's own ~726KB listing does.
  const padding = join(root, 'aaa-padding');
  mkdirSync(padding, { recursive: true });
  for (let i = 0; i < 900; i += 1) {
    writeFileSync(join(padding, `file-${String(i).padStart(4, '0')}-${'x'.repeat(40)}.txt`), `${i}\n`);
  }
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'fixture']);
  const first = git(root, ['rev-parse', 'HEAD']);
  const listing = git(root, ['ls-tree', '-r', '--full-tree', first]);
  assert.ok(listing.indexOf('package.json') > 64 * 1024, 'fixture must place the manifest beyond the clamp');

  const emptyInputHash = createHash('sha256').update('').digest('hex');
  const before = dependencySourceFingerprintAtCommit(root, first, defaultRunGit);
  assert.notEqual(before, emptyInputHash, 'the manifest set must not be empty');

  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"node_modules/new":{}}}\n');
  git(root, ['add', '--', 'package-lock.json']);
  git(root, ['commit', '-q', '-m', 'lockfile change']);
  const second = git(root, ['rev-parse', 'HEAD']);
  const after = dependencySourceFingerprintAtCommit(root, second, defaultRunGit);
  assert.notEqual(after, before, 'a lockfile change must change the dependency source identity');

  const isolation = readFileSync(join(repositoryRoot, 'src/worktree-run-isolation.js'), 'utf8');
  const lsTreeCalls = isolation.match(/\['ls-tree', '-r', '--full-tree', baselineCommit\][^\n]*/g) || [];
  assert.equal(lsTreeCalls.length, 2);
  for (const call of lsTreeCalls) assert.match(call, /retainFullOutput: true/);
});
