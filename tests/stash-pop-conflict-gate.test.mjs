import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';

import {
  evaluateMarkerFreeStashPopAutoResolve,
  evaluateTrackedWorkingTreeConflictState,
  resolveMarkerFreeStashPopFailure,
  scanRawBytesForRealConflictMarkers,
} from '../src/stash-pop-conflict-gate.js';

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'orbit-stash-pop-gate-'));
}

function gitRunner({ diff = '', status = '', tracked = '', grep = null } = {}) {
  const calls = [];
  // Marker candidates come from `git grep` now; keep `tracked` as the input the
  // tests already express and derive newline-separated grep hits from it unless
  // a test overrides `grep` directly. Empty candidates = git grep exit 1.
  const grepHits = grep != null ? grep : tracked.split('\0').filter(Boolean).join('\n');
  const runGit = async args => {
    calls.push(args);
    if (args.join(' ') === 'diff --name-only --diff-filter=U') return { status: 0, stdout: diff, stderr: '' };
    if (args.join(' ') === 'status --porcelain=v1') return { status: 0, stdout: status, stderr: '' };
    if (args.join(' ') === 'ls-files -z') return { status: 0, stdout: tracked, stderr: '' };
    if (args[0] === 'grep') return grepHits ? { status: 0, stdout: grepHits + '\n', stderr: '' } : { status: 1, stdout: '', stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected git ${args.join(' ')}` };
  };
  runGit.calls = calls;
  return runGit;
}

function realGitRunner(root) {
  return async args => {
    const result = spawnGit(root, args);
    return { status: result.status, code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
}

function git(root, ...args) {
  const result = spawnGit(root, args);
  if (result.status !== 0) {
    throw Object.assign(new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`), {
      stdout: result.stdout, stderr: result.stderr, status: result.status,
    });
  }
  return result.stdout;
}

async function initializedGitProject() {
  const root = await tempProject();
  git(root, 'init');
  git(root, 'config', 'user.email', 'orbit-test@example.invalid');
  git(root, 'config', 'user.name', 'Orbit Test');
  return root;
}

test('create path: marker-free CRLF-only non-churn file with no unmerged index auto-resolves and drops stash', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'server.js'), 'function ok() {\r\n  return true;\r\n}\r\n', 'utf8');
    const gateRunGit = gitRunner();
    const restore = {
      success: false,
      code: 'STASH_CONFLICT',
      conflictedFiles: ['server.js'],
      unsupportedFiles: [],
      unsafeUntrackedFiles: [],
      restoredFiles: [],
      stashRef: 'stash@{0}',
      stashSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    let dropped = false;
    const result = await resolveMarkerFreeStashPopFailure({
      restore,
      stashRef: 'stash@{0}',
      candidateFiles: restore.conflictedFiles,
      evaluateGate: candidateFiles => evaluateMarkerFreeStashPopAutoResolve({
        projectRoot: root,
        candidateFiles,
        runGit: gateRunGit,
      }),
      dropStashKeepingWorkingTree: async ({ stashRef, stashSha }) => {
        dropped = true;
        return { ok: true, autoResolved: true, restoredFiles: [], stashDropped: true, stashRef, stashSha };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.autoResolved, true);
    assert.equal(result.stashDropped, true);
    assert.equal(result.stashRef, 'stash@{0}');
    assert.equal(result.stashSha, restore.stashSha);
    assert.equal(dropped, true);
    assert.deepEqual(result.markerFreeFiles, ['server.js']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('create path: real conflict marker pauses instead of dropping stash', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'server.js'), '<<<<<<<\nours\n=======\ntheirs\n>>>>>>>\n', 'utf8');
    const restore = { stashRef: 'stash@{0}', stashSha: 'a'.repeat(40), conflictedFiles: ['server.js'] };
    const result = await resolveMarkerFreeStashPopFailure({
      restore,
      candidateFiles: restore.conflictedFiles,
      evaluateGate: candidateFiles => evaluateMarkerFreeStashPopAutoResolve({
        projectRoot: root,
        candidateFiles,
        runGit: gitRunner(),
      }),
      dropStashKeepingWorkingTree: async () => {
        throw new Error('must not drop stash');
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'gate_blocked');
    assert.equal(result.gate.reason, 'candidate_not_confirmed_clean');
    assert.equal(result.gate.unsafeFiles[0].reason, 'markers');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('create path: unmerged index entry with no text marker pauses', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'server.js'), 'plain text\n', 'utf8');
    const restore = { stashRef: 'stash@{0}', stashSha: 'a'.repeat(40), conflictedFiles: ['server.js'] };
    const result = await resolveMarkerFreeStashPopFailure({
      restore,
      candidateFiles: restore.conflictedFiles,
      evaluateGate: candidateFiles => evaluateMarkerFreeStashPopAutoResolve({
        projectRoot: root,
        candidateFiles,
        runGit: gitRunner({ diff: 'server.js\n', status: 'UU server.js\n' }),
      }),
      dropStashKeepingWorkingTree: async () => {
        throw new Error('must not drop stash');
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.gate.reason, 'unmerged_entries_remain');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('create path: resolved binary is allowed while rename/missing and unscanned unmerged candidates pause', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'binary.dat'), Buffer.from([0x00, 0x01, 0x02]));
    const binary = await evaluateMarkerFreeStashPopAutoResolve({
      projectRoot: root,
      candidateFiles: ['binary.dat'],
      runGit: gitRunner(),
    });
    assert.equal(binary.ok, true);
    assert.equal(binary.scans[0].reason, 'binary_resolved');

    const missing = await evaluateMarkerFreeStashPopAutoResolve({
      projectRoot: root,
      candidateFiles: ['renamed.md'],
      runGit: gitRunner(),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.unsafeFiles[0].reason, 'missing');

    await writeFile(join(root, 'present.md'), 'clean\n', 'utf8');
    const unscanned = await evaluateMarkerFreeStashPopAutoResolve({
      projectRoot: root,
      candidateFiles: ['present.md'],
      runGit: gitRunner({ diff: 'other.md\n', status: 'UU other.md\n' }),
    });
    assert.equal(unscanned.ok, false);
    assert.equal(unscanned.reason, 'unmerged_not_scanned');
    assert.deepEqual(unscanned.missingUnmergedFiles, ['other.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('clear path gate: phantom pause clears, real marker pause stays', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'server.js'), '}\r\n', 'utf8');
    const phantom = await evaluateMarkerFreeStashPopAutoResolve({
      projectRoot: root,
      candidateFiles: ['server.js'],
      runGit: gitRunner(),
    });
    assert.equal(phantom.ok, true);

    await writeFile(join(root, 'server.js'), '<<<<<<<\nreal\n>>>>>>>\n', 'utf8');
    const real = await evaluateMarkerFreeStashPopAutoResolve({
      projectRoot: root,
      candidateFiles: ['server.js'],
      runGit: gitRunner(),
    });
    assert.equal(real.ok, false);
    assert.equal(real.unsafeFiles[0].reason, 'markers');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('marker scanner matches line-start <<<<<<< and >>>>>>> without requiring trailing spaces', () => {
  assert.equal(scanRawBytesForRealConflictMarkers(Buffer.from('<<<<<<<\n')).hasMarkers, true);
  assert.equal(scanRawBytesForRealConflictMarkers(Buffer.from('>>>>>>>\n')).hasMarkers, true);
  assert.equal(scanRawBytesForRealConflictMarkers(Buffer.from('=======\n')).hasMarkers, false);
  assert.equal(scanRawBytesForRealConflictMarkers(Buffer.from('x<<<<<<<\n')).hasMarkers, false);
});

test('tracked working tree conflict state blocks on unmerged index entries', async () => {
  const root = await tempProject();
  try {
    const result = await evaluateTrackedWorkingTreeConflictState({
      projectRoot: root,
      runGit: gitRunner({ diff: 'src/server.js\n' }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.hasConflict, true);
    assert.equal(result.reason, 'unmerged_entries');
    assert.deepEqual(result.unmergedFiles, ['src/server.js']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('tracked working tree conflict state blocks on conflict markers in tracked files', async () => {
  const root = await tempProject();
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'server.js'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n', 'utf8');

    const result = await evaluateTrackedWorkingTreeConflictState({
      projectRoot: root,
      runGit: gitRunner({ tracked: 'src/server.js\0' }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.hasConflict, true);
    assert.equal(result.reason, 'conflict_markers');
    assert.deepEqual(result.markerFiles.map(file => file.path), ['src/server.js']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('tracked working tree conflict state allows marker-free tracked dirty content', async () => {
  const root = await tempProject();
  try {
    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'docs', 'notes.md'), 'uncommitted notes\nwithout conflict markers\n', 'utf8');

    const result = await evaluateTrackedWorkingTreeConflictState({
      projectRoot: root,
      runGit: gitRunner({ tracked: 'docs/notes.md\0' }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.hasConflict, false);
    assert.equal(result.reason, 'clean');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('tracked trailing whitespace and blank EOF lines are not conflicts', async () => {
  const root = await tempProject();
  try {
    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'docs', 'notes.md'), 'trailing whitespace   \n\n', 'utf8');
    const result = await evaluateTrackedWorkingTreeConflictState({
      projectRoot: root,
      runGit: gitRunner({ tracked: 'docs/notes.md\0' }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.hasConflict, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('real git diff --check whitespace failure remains non-blocking', async () => {
  const root = await initializedGitProject();
  try {
    await writeFile(join(root, 'notes.md'), 'clean\n', 'utf8');
    git(root, 'add', 'notes.md');
    git(root, 'commit', '-m', 'base');
    await writeFile(join(root, 'notes.md'), 'trailing whitespace   \n\n', 'utf8');
    const diffCheck = spawnGit(root, ['diff', '--check']);
    assert.notEqual(diffCheck.status, 0);
    assert.match(diffCheck.stdout, /trailing whitespace|blank line at EOF/i);
    const result = await evaluateTrackedWorkingTreeConflictState({ projectRoot: root, runGit: realGitRunner(root) });
    assert.equal(result.hasConflict, false);
    assert.equal(result.reason, 'clean');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('real unmerged index entry is a blocking conflict and names the file', async () => {
  const root = await initializedGitProject();
  try {
    await writeFile(join(root, 'shared.txt'), 'base\n', 'utf8');
    git(root, 'add', 'shared.txt');
    git(root, 'commit', '-m', 'base');
    git(root, 'checkout', '-b', 'other');
    await writeFile(join(root, 'shared.txt'), 'other\n', 'utf8');
    git(root, 'commit', '-am', 'other');
    git(root, 'checkout', 'master');
    await writeFile(join(root, 'shared.txt'), 'master\n', 'utf8');
    git(root, 'commit', '-am', 'master');
    const merge = spawnGit(root, ['merge', 'other']);
    assert.notEqual(merge.status, 0);
    const result = await evaluateTrackedWorkingTreeConflictState({ projectRoot: root, runGit: realGitRunner(root) });
    assert.equal(result.hasConflict, true);
    assert.equal(result.reason, 'unmerged_entries');
    assert.deepEqual(result.unmergedFiles, ['shared.txt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('queue churn files never contribute markers or unmerged entries to conflict state', async () => {
  const root = await tempProject();
  try {
    await writeFile(join(root, 'COMPLETION_LOG.md'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n', 'utf8');
    for (const runGit of [
      gitRunner({ tracked: 'COMPLETION_LOG.md\0' }),
      gitRunner({ diff: 'COMPLETION_LOG.md\n', tracked: 'COMPLETION_LOG.md\0' }),
    ]) {
      const result = await evaluateTrackedWorkingTreeConflictState({ projectRoot: root, runGit });
      assert.equal(result.hasConflict, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('orphaned rebase directory on an attached branch is stale, not a conflict', async () => {
  const root = await tempProject();
  try {
    await mkdir(join(root, '.git', 'rebase-merge'), { recursive: true });
    const runGit = async args => {
      const command = args.join(' ');
      if (command === 'diff --name-only --diff-filter=U') return { status: 0, stdout: '', stderr: '' };
      if (command === 'ls-files -z') return { status: 0, stdout: '', stderr: '' };
      if (command === 'rev-parse --git-dir') return { status: 0, stdout: '.git\n', stderr: '' };
      if (command === 'symbolic-ref -q HEAD') return { status: 0, stdout: 'refs/heads/master\n', stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected git command' };
    };
    const result = await evaluateTrackedWorkingTreeConflictState({ projectRoot: root, runGit });
    assert.equal(result.hasConflict, false);
    assert.equal(result.reason, 'stale_rebase_state');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('detached HEAD inside a rebase directory is an active conflict state', async () => {
  const root = await tempProject();
  try {
    await mkdir(join(root, '.git', 'rebase-apply'), { recursive: true });
    const runGit = async args => {
      const command = args.join(' ');
      if (command === 'diff --name-only --diff-filter=U') return { status: 0, stdout: '', stderr: '' };
      if (command === 'ls-files -z') return { status: 0, stdout: '', stderr: '' };
      if (command === 'rev-parse --git-dir') return { status: 0, stdout: '.git\n', stderr: '' };
      if (command === 'symbolic-ref -q HEAD') return { status: 1, stdout: '', stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected git command' };
    };
    const result = await evaluateTrackedWorkingTreeConflictState({ projectRoot: root, runGit });
    assert.equal(result.hasConflict, true);
    assert.equal(result.reason, 'active_rebase_state');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
