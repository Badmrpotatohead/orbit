import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { guardCommittedBootIntegrity } from '../src/boot-integrity-guard.js';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    env: cleanGitEnv(),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function fixture() {
  const root = mkdtempSync(join(process.cwd(), '.tmp-boot-integrity-5625-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit-tests@example.com']);
  git(root, ['config', 'user.name', 'Orbit Tests']);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, 'src', 'server.js'), 'export const boot = true;\n');
  git(root, ['add', '--', 'package.json', 'src/server.js']);
  git(root, ['commit', '-m', 'base']);
  return {
    root,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

test('stranded local import target is parked for explicit recovery without staging', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, 'src', 'server.js'), "import { runIndexJanitor } from './index-janitor.js';\nrunIndexJanitor();\n");
    writeFileSync(join(f.root, 'src', 'index-janitor.js'), 'export function runIndexJanitor() {}\n');
    writeFileSync(join(f.root, 'unrelated.txt'), 'must remain untracked\n');
    git(f.root, ['add', '--', 'src/server.js']);
    git(f.root, ['commit', '-m', 'add janitor import only']);
    const attributedCommit = git(f.root, ['rev-parse', 'HEAD']);
    const indexBefore = execFileSync('git', ['show', ':src/server.js'], { cwd: f.root });
    const logs = [];

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      log: message => logs.push(message),
    });

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.blocked[0].parked, true);
    assert.equal(result.blocked[0].target, 'src/index-janitor.js');
    assert.equal(git(f.root, ['show', `${result.blocked[0].refName}:src/index-janitor.js`]), 'export function runIndexJanitor() {}');
    assert.equal(git(f.root, ['status', '--porcelain', '--', 'src/index-janitor.js']), '?? src/index-janitor.js');
    assert.deepEqual(execFileSync('git', ['show', ':src/server.js'], { cwd: f.root }), indexBefore);
    assert.equal(git(f.root, ['status', '--porcelain', '--', 'unrelated.txt']), '?? unrelated.txt');
    assert.match(logs.join('\n'), /PARKED src\/server\.js → \.\/index-janitor\.js target=src\/index-janitor\.js/);

    // The operator action is the only step that integrates the parked work.
    rmSync(join(f.root, 'src', 'index-janitor.js'));
    git(f.root, ['cherry-pick', result.blocked[0].refName]);
    const recovered = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit: git(f.root, ['rev-parse', 'HEAD']),
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));

    let shippedCommit = null;
    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 5625,
      slug: 'fixture',
      attributedCommit: git(f.root, ['rev-parse', 'HEAD']),
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      publishCommit: async ({ commitResult }) => {
        shippedCommit = commitResult.commitHash;
        return { state: 'SHIPPED', push: { attempted: true, exitCode: 0 } };
      },
      persistPushResult: () => {},
    });
    assert.equal(publishResult.published, true);
    assert.equal(shippedCommit, git(f.root, ['rev-parse', 'HEAD']));
  } finally {
    f.cleanup();
  }
});

test('truly missing local import blocks publish with a diagnosable reason', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, 'src', 'server.js'), "import { missing } from './missing.js';\nmissing();\n");
    git(f.root, ['add', '--', 'src/server.js']);
    git(f.root, ['commit', '-m', 'add missing import']);
    const attributedCommit = git(f.root, ['rev-parse', 'HEAD']);
    let publishCalls = 0;
    const persisted = [];

    const result = await publishAttributedFinalizationCommit({
      rowId: 5625,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      publishCommit: async () => { publishCalls += 1; return { state: 'SHIPPED', push: { attempted: true, exitCode: 0 } }; },
      persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    });

    assert.equal(result.decision, 'blocked');
    assert.equal(publishCalls, 0);
    assert.equal(persisted[0].push.category, 'dangling-local-import');
    assert.match(result.reason, /dangling local import: src\/server\.js → \.\/missing\.js \(file not in commit\)/);
  } finally {
    f.cleanup();
  }
});

// #8471: review-only publication inspects a commit on another ref while the
// registered checkout stays on a dirty canonical branch. Fixture shape mirrors
// People fc1a21a: build-budget-43.mjs imports basic-component-budget-43.mjs,
// present in the attributed tree but absent from the unrelated HEAD.
function reviewRefFixture({ includeTarget }) {
  const f = fixture();
  const base = git(f.root, ['rev-parse', 'HEAD']);
  const canonical = git(f.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(f.root, ['checkout', '-q', '-b', 'review/people-43']);
  mkdirSync(join(f.root, 'evidence'), { recursive: true });
  writeFileSync(join(f.root, 'evidence', 'build-budget-43.mjs'), "import { budget } from './basic-component-budget-43.mjs';\nbudget();\n");
  const paths = ['evidence/build-budget-43.mjs'];
  if (includeTarget) {
    writeFileSync(join(f.root, 'evidence', 'basic-component-budget-43.mjs'), 'export function budget() {}\n');
    paths.push('evidence/basic-component-budget-43.mjs');
  }
  git(f.root, ['add', '--', ...paths]);
  git(f.root, ['commit', '-q', '-m', 'review evidence']);
  const attributedCommit = git(f.root, ['rev-parse', 'HEAD']);
  git(f.root, ['checkout', '-q', canonical]);
  rmSync(join(f.root, 'evidence'), { recursive: true, force: true });
  // Dirty canonical checkout: an operator edit that must survive untouched.
  writeFileSync(join(f.root, 'src', 'server.js'), 'export const boot = "operator edit";\n');
  // Real Git, called synchronously, so these cases do not depend on the
  // governed executor worker's admission.
  const runGit = (args, options = {}) => {
    const result = spawnSync('git', args, { cwd: options.cwd || f.root, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true });
    return { status: result.status ?? -1, stdout: result.stdout || '', stderr: result.stderr || result.error?.message || '' };
  };
  return { ...f, base, canonical, attributedCommit, runGit };
}

test('#8471 attributed review commit passes when its import target is absent only from an unrelated HEAD', async () => {
  const f = reviewRefFixture({ includeTarget: true });
  try {
    const statusBefore = git(f.root, ['status', '--porcelain']);
    const indexBefore = git(f.root, ['ls-files', '-s']);
    assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.base);
    const result = await guardCommittedBootIntegrity({ projectRoot: f.root, attributedCommit: f.attributedCommit, runGit: f.runGit });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.inspected, true);
    assert.deepEqual(result.blocked, []);
    assert.equal(result.shipCommit, f.attributedCommit);
    assert.equal(git(f.root, ['status', '--porcelain']), statusBefore);
    assert.equal(git(f.root, ['ls-files', '-s']), indexBefore);
    assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.base);
    assert.equal(git(f.root, ['rev-parse', 'review/people-43']), f.attributedCommit);
    assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit']), '');
  } finally {
    f.cleanup();
  }
});

test('#8471 attributed review commit missing its own import target still blocks without touching the checkout', async () => {
  const f = reviewRefFixture({ includeTarget: false });
  try {
    const statusBefore = git(f.root, ['status', '--porcelain']);
    const indexBefore = git(f.root, ['ls-files', '-s']);
    const result = await guardCommittedBootIntegrity({ projectRoot: f.root, attributedCommit: f.attributedCommit, runGit: f.runGit });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.reason, /dangling local import: evidence\/build-budget-43\.mjs → \.\/basic-component-budget-43\.mjs \(file not in commit\)/);
    assert.equal(git(f.root, ['status', '--porcelain']), statusBefore);
    assert.equal(git(f.root, ['ls-files', '-s']), indexBefore);
    assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.base);
    assert.equal(git(f.root, ['rev-parse', 'review/people-43']), f.attributedCommit);
  } finally {
    f.cleanup();
  }
});

test('clean committed imports pass without false positives from packages or source text', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, 'src', 'existing.js'), 'export const existing = true;\n');
    git(f.root, ['add', '--', 'src/existing.js']);
    git(f.root, ['commit', '-m', 'add existing module']);
    writeFileSync(join(f.root, 'src', 'server.js'), [
      "import express from 'express';",
      "import './existing.js';",
      "export { existing } from './existing.js';",
      "export const lazy = import('./existing.js');",
      "export const common = require('./existing');",
      "// import './comment-only-ghost.js';",
      "export const example = \"require('./string-only-ghost.js')\";",
      '',
    ].join('\n'));
    git(f.root, ['add', '--', 'src/server.js']);
    git(f.root, ['commit', '-m', 'clean imports']);
    const attributedCommit = git(f.root, ['rev-parse', 'HEAD']);
    let publishCalls = 0;

    const result = await publishAttributedFinalizationCommit({
      rowId: 5625,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'commit-only' } },
      publishCommit: async () => {
        publishCalls += 1;
        return { state: 'LOCAL_ONLY_COMPLETE', push: { attempted: false, category: 'no-upstream' } };
      },
      persistPushResult: () => {},
    });

    assert.equal(result.published, true);
    assert.equal(result.integrity.ok, true);
    assert.equal(result.integrity.repaired.length, 0);
    assert.equal(publishCalls, 1);
  } finally {
    f.cleanup();
  }
});
