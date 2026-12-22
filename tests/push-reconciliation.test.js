import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';
import {
  agentReportedSettlementVerdict,
  buildCommittedLocalReason,
  committedLocalPushLine,
  confirmRemoteContainment,
  patchCompletionLogBlockForCommittedLocal,
  patchCompletionLogBlockForRemoteConfirmed,
  patchCompletionLogEntry,
} from '../src/push-reconciliation.js';
import { getProjectRemoteHealth, inspectCommitPublishState } from '../src/git-publish-state.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';
import { assertCompletionLogBlockCoherent } from '../src/completion-log-coherence.js';

function git(cwd, args, opts = {}) {
  const result = spawnGit(cwd, args, {
    extraEnv: { GIT_TERMINAL_PROMPT: '0' },
    spawnOpts: { stdio: opts.stdio || ['ignore', 'pipe', 'pipe'] },
  });
  if (result.status !== 0) {
    throw Object.assign(new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`), {
      stdout: result.stdout, stderr: result.stderr, status: result.status,
    });
  }
  return result.stdout;
}

function runGit(cwd) {
  return (args, opts = {}) => {
    const res = spawnGit(cwd, args, {
      extraEnv: { GIT_TERMINAL_PROMPT: '0' },
      spawnOpts: { timeout: opts.timeout || 10000 },
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  };
}

function makeRepo(root) {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  return root;
}

test('fake remote reject leaves row/log/projection committed-local, not shipped', () => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-push-reject-'));
  try {
    const remote = join(base, 'remote.git');
    git(base, ['init', '--bare', remote]);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    const local = makeRepo(join(base, 'local'));
    git(local, ['remote', 'add', 'origin', remote]);
    writeFileSync(join(local, 'file.txt'), 'initial\n');
    git(local, ['add', 'file.txt']);
    git(local, ['commit', '-m', 'initial']);
    git(local, ['push', '-u', 'origin', 'main']);

    const other = join(base, 'other');
    git(base, ['clone', remote, other]);
    git(other, ['config', 'user.email', 'other@example.com']);
    git(other, ['config', 'user.name', 'Other']);
    writeFileSync(join(other, 'other.txt'), 'remote ahead\n');
    git(other, ['add', 'other.txt']);
    git(other, ['commit', '-m', 'remote ahead']);
    git(other, ['push', 'origin', 'main']);

    writeFileSync(join(local, 'impl.txt'), 'local implementation\n');
    git(local, ['add', 'impl.txt']);
    git(local, ['commit', '-m', '[Orbit] Prompt #4919 - local only implementation']);
    const commit = git(local, ['rev-parse', 'HEAD']).trim();
    const push = spawnGit(local, ['push', 'origin', 'main'], { extraEnv: { GIT_TERMINAL_PROMPT: '0' } });
    assert.notEqual(push.status, 0);

    const reason = buildCommittedLocalReason({
      commit,
      branch: 'main',
      upstream: 'origin/main',
      remote: 'origin',
      pushMode: 'normal',
      pushStatus: 'failed',
      pushStderr: push.stderr,
      checkedAt: '2026-07-10T00:00:00.000Z',
    });
    const entries = buildProjection({
      commits: [{
        hash: commit,
        shortHash: commit.slice(0, 8),
        committedAt: '2026-07-10T00:00:01.000Z',
        author: 'Orbit Test',
        message: '[Orbit] Prompt #4919 - local only implementation',
        files: ['impl.txt'],
      }],
      promptRows: [{
        id: 4919,
        prompt_number: '4919',
        status: 'partial',
        content: '[Orbit] Prompt #4919 - local only implementation',
        terminal_reason: JSON.stringify(reason),
        reported_commit_hash: commit,
        commit_verified_hash: commit,
      }],
    });
    assert.equal(entries[0].finalState, 'COMMITTED_LOCAL_UNPUSHED');
    assert.equal(entries[0].notShippedKind, 'committed-local-unpushed');
    assert.ok(entries[0].flags.includes('not-shipped-committed-local-unpushed'));
    assert.doesNotMatch(toViewEntry(entries[0]).status, /Shipped/);

    const logBlock = `## PROMPT #4919 - local only implementation\n**Status:** ✅ Shipped\n**Commit:** ${commit}\n**Notes:** done\n`;
    const patched = patchCompletionLogBlockForCommittedLocal(logBlock, reason);
    assert.match(patched, /\*\*Status:\*\* ⚠️ Committed Locally/);
    assert.match(patched, /\*\*Push:\*\* Committed locally; not confirmed on origin\/main:/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('reconciliation confirms a stranded commit after manual push', async () => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-push-confirm-'));
  try {
    const remote = join(base, 'remote.git');
    git(base, ['init', '--bare', remote]);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    const local = makeRepo(join(base, 'local'));
    git(local, ['remote', 'add', 'origin', remote]);
    writeFileSync(join(local, 'file.txt'), 'initial\n');
    git(local, ['add', 'file.txt']);
    git(local, ['commit', '-m', 'initial']);
    git(local, ['push', '-u', 'origin', 'main']);
    writeFileSync(join(local, 'impl.txt'), 'manual later\n');
    git(local, ['add', 'impl.txt']);
    git(local, ['commit', '-m', '[Orbit] Prompt #4919 - stranded']);
    const commit = git(local, ['rev-parse', 'HEAD']).trim();

    let before = await confirmRemoteContainment({ commit, runGit: runGit(local), branch: 'main', upstream: 'origin/main', remote: 'origin', fetch: true });
    assert.equal(before.confirmed, false);
    git(local, ['push', 'origin', 'main']);
    const after = await confirmRemoteContainment({ commit, runGit: runGit(local), branch: 'main', upstream: 'origin/main', remote: 'origin', fetch: true });
    assert.equal(after.confirmed, true);
    assert.equal(after.remoteRef, 'origin/main');

    const log = `## PROMPT #4919 - stranded\n**Status:** ⚠️ Committed Locally\n**Commit:** ${commit}\n**Push:** ${committedLocalPushLine(buildCommittedLocalReason({ commit, upstream: 'origin/main' }))}\n**Notes:** done\n`;
    const patched = patchCompletionLogEntry(log, '4919', block => patchCompletionLogBlockForRemoteConfirmed(block, after.remoteRef));
    assert.equal(patched.changed, true);
    assert.match(patched.content, /\*\*Status:\*\* ✅ Shipped/);
    assert.match(patched.content, /\*\*Push:\*\* Confirmed on origin\/main/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('remote confirmation preserves curated not-GREEN markdown and rejects contradictory writes', () => {
  for (const status of ['❌ Superseded', '❌ Failed', '⚠️ Partial']) {
    const block = `## PROMPT #529 — rejected pin\n**Status:** ${status}\n**Commit:** ${'a'.repeat(40)}\n**Notes:** Later prompts superseded it; this entry is retained as failed historical context and is not a GREEN claim.\n`;
    const patched = patchCompletionLogBlockForRemoteConfirmed(block, 'refs/remotes/origin/master');
    assert.match(patched, new RegExp(`\\*\\*Status:\\*\\* ${status.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(patched, /\*\*Push:\*\* Confirmed on refs\/remotes\/origin\/master/);
    assert.doesNotMatch(patched, /\*\*Status:\*\* ✅ Shipped/);
  }

  assert.throws(() => assertCompletionLogBlockCoherent(
    '## PROMPT #529 — contradiction\n**Status:** ✅ Shipped\n**Notes:** This entry is retained as failed historical context and is not a GREEN claim.\n',
  ), error => error?.code === 'ERR_COMPLETION_LOG_STATUS_NOTES_CONTRADICTION');
});

test('canonical branch edge cases surface explicit unconfirmed reasons', async () => {
  const unconfigured = await confirmRemoteContainment({
    commit: 'abcdef1234567890',
    runGit: async () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(unconfigured.confirmed, false);
  assert.match(unconfigured.reason, /configured canonical branch/);

  const noUpstream = await confirmRemoteContainment({
    commit: 'abcdef1234567890',
    branch: 'main',
    runGit: async (args) => {
      if (args[0] === 'remote') return { status: 1, stdout: '', stderr: 'No such remote' };
      return { status: 1, stdout: '', stderr: 'not contained' };
    },
  });
  assert.equal(noUpstream.confirmed, false);
  assert.match(noUpstream.reason, /origin remote is missing/);

  const nonOrigin = await confirmRemoteContainment({
    commit: 'abcdef1234567890',
    branch: 'main',
    upstream: 'upstream/main',
    runGit: async (args) => {
      if (args[0] === 'rev-parse' && args.includes('HEAD')) return { status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'remote') return { status: 0, stdout: 'https://example.com/origin.git\n', stderr: '' };
      if (args[0] === 'merge-base') return { status: 1, stdout: '', stderr: 'not ancestor' };
      if (args[0] === 'branch') return { status: 0, stdout: '  upstream/main\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(nonOrigin.confirmed, true);
  assert.equal(nonOrigin.remoteRef, 'upstream/main');

  const noOrigin = await confirmRemoteContainment({
    commit: 'abcdef1234567890',
    branch: 'main',
    runGit: async (args) => {
      if (args[0] === 'remote') return { status: 1, stdout: '', stderr: 'No such remote' };
      return { status: 1, stdout: '', stderr: 'not contained' };
    },
  });
  assert.equal(noOrigin.confirmed, false);
  assert.match(noOrigin.reason, /origin remote is missing|no upstream/);
});

test('confirmRemoteContainment does NOT fetch when the commit is already contained locally', async () => {
  const commit = 'a'.repeat(40);
  let fetchCount = 0;
  const runGit = async (args) => {
    if (args[0] === 'remote' && args[1] === 'get-url') return { status: 0, stdout: 'git@github.com:x/y.git' };
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { status: 0, stdout: '' };
    if (args[0] === 'fetch') { fetchCount += 1; return { status: 0, stdout: '' }; }
    return { status: 0, stdout: '' };
  };
  const res = await confirmRemoteContainment({ commit, runGit, branch: 'master', upstream: 'origin/master', remote: 'origin' });
  assert.equal(res.confirmed, true);
  assert.equal(fetchCount, 0); // the fix: already-pushed work confirms with zero network fetch
});

test('confirmRemoteContainment fetches exactly once when the commit is not yet in the local ref', async () => {
  const commit = 'b'.repeat(40);
  let fetchCount = 0;
  let ancestorCalls = 0;
  const runGit = async (args) => {
    if (args[0] === 'remote' && args[1] === 'get-url') return { status: 0, stdout: 'git@github.com:x/y.git' };
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      ancestorCalls += 1;
      return { status: ancestorCalls === 1 ? 1 : 0, stdout: '' }; // absent locally, present after fetch
    }
    if (args[0] === 'branch' && args[1] === '-r') return { status: 1, stdout: '' };
    if (args[0] === 'fetch') { fetchCount += 1; return { status: 0, stdout: '' }; }
    return { status: 0, stdout: '' };
  };
  const res = await confirmRemoteContainment({ commit, runGit, branch: 'master', upstream: 'origin/master', remote: 'origin' });
  assert.equal(res.confirmed, true);
  assert.equal(fetchCount, 1); // one fetch, then the re-check confirms
});

test('one refreshed project health is reused for every reconcile-row containment check', async () => {
  const onRemote = 'c'.repeat(40);
  const notOnRemote = 'd'.repeat(40);
  let fetchCount = 0;
  const runGit = async (args) => {
    if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'main\n' };
    if (args[0] === 'config' && args.at(-1).endsWith('.remote')) return { status: 0, stdout: 'origin\n' };
    if (args[0] === 'config' && args.at(-1).endsWith('.merge')) return { status: 0, stdout: 'refs/heads/main\n' };
    if (args[0] === 'rev-parse' && args.includes('@{upstream}')) return { status: 0, stdout: 'origin/main\n' };
    if (args[0] === 'fetch') { fetchCount += 1; return { status: 0, stdout: '' }; }
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') return { status: 0, stdout: 'e'.repeat(40) + '\n' };
    if (args[0] === 'rev-list') return { status: 0, stdout: '0\n' };
    if (args[0] === 'cat-file') return { status: 0, stdout: '' };
    if (args[0] === 'merge-base') {
      if (args[3] === 'origin/main') return { status: args[2] === onRemote ? 0 : 1, stdout: '' };
      return { status: 0, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };
  const project = { gitPublish: { mode: 'push-upstream', branch: 'main', remote: 'origin' } };
  const health = await getProjectRemoteHealth({ cwd: 'reconcile-pass-success', project, runGit, forceRefresh: true });
  const present = await inspectCommitPublishState({ cwd: 'reconcile-pass-success', commit: onRemote, project, runGit, health });
  const absent = await inspectCommitPublishState({ cwd: 'reconcile-pass-success', commit: notOnRemote, project, runGit, health });

  assert.equal(fetchCount, 1);
  assert.equal(present.state, 'SHIPPED');
  assert.equal(absent.state, 'COMMITTED_NOT_PUSHED');
});

test('a failed project refresh is reused as unknown without another row fetch', async () => {
  const commit = 'f'.repeat(40);
  let fetchCount = 0;
  const runGit = async (args) => {
    if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'main\n' };
    if (args[0] === 'config' && args.at(-1).endsWith('.remote')) return { status: 0, stdout: 'origin\n' };
    if (args[0] === 'config' && args.at(-1).endsWith('.merge')) return { status: 0, stdout: 'refs/heads/main\n' };
    if (args[0] === 'rev-parse' && args.includes('@{upstream}')) return { status: 0, stdout: 'origin/main\n' };
    if (args[0] === 'fetch') { fetchCount += 1; return { status: 1, stderr: 'network unavailable' }; }
    if (args[0] === 'cat-file') return { status: 0, stdout: '' };
    if (args[0] === 'merge-base') return { status: 0, stdout: '' };
    return { status: 0, stdout: '' };
  };
  const project = { gitPublish: { mode: 'push-upstream', branch: 'main', remote: 'origin' } };
  const health = await getProjectRemoteHealth({ cwd: 'reconcile-pass-failure', project, runGit, forceRefresh: true });
  const first = await inspectCommitPublishState({ cwd: 'reconcile-pass-failure', commit, project, runGit, health });
  const second = await inspectCommitPublishState({ cwd: 'reconcile-pass-failure', commit: '1'.repeat(40), project, runGit, health });

  assert.equal(fetchCount, 1);
  assert.equal(first.state, 'REMOTE_STATUS_UNKNOWN');
  assert.equal(second.state, 'REMOTE_STATUS_UNKNOWN');
});

test('#8346 an inferred exit status cannot become an agent report during publication recovery', () => {
  for (const source of ['process-exit-attribution', 'agent-reported-startup-delayed']) {
    const row = { verdict: 'failed', status: 'failed', verdict_source: 'inferred', report_status: 'Failed', report_seen_at: null,
      terminal_reason: JSON.stringify({ state: 'FAILED', evidence: { source } }) };
    assert.equal(agentReportedSettlementVerdict(row), null, source);
    assert.equal(agentReportedSettlementVerdict({ ...row, implementation_completeness: 'incomplete' }), 'partial');
    assert.equal(agentReportedSettlementVerdict({ ...row, report_seen_at: '2026-10-23T00:00:00.000Z' }), 'failed');
    assert.equal(agentReportedSettlementVerdict({ ...row, verdict_source: 'manual' }), 'failed');
    assert.equal(agentReportedSettlementVerdict({ ...row, verdict_source_canonical: 'agent_report' }), 'failed');
    assert.equal(agentReportedSettlementVerdict({ ...row, terminal_reason: JSON.stringify({ state: 'FAILED', evidence: { source: 'verification' } }) }), 'failed');
  }
});
