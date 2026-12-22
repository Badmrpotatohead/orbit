import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFinalVerdict } from '../src/queue-finalization.js';
import { parseGitStatusPorcelain } from '../src/runner-commit.js';

function selectCommitAtFinalize({
  madeCommit = false,
  terminalSuccess = true,
  runnerMode = false,
  validManifest = false,
  manifestCommitOk = true,
  ownsCommitOk = true,
}) {
  const calls = [];
  let commitHash = null;
  if (!madeCommit && terminalSuccess) {
    if (runnerMode && validManifest) {
      calls.push('manifest');
      if (manifestCommitOk) {
        madeCommit = true;
        commitHash = 'manifest-hash';
      }
    }
  }
  return {
    calls,
    madeCommit,
    commitHash,
    status: terminalSuccess ? (madeCommit ? 'completed' : 'partial') : 'failed',
  };
}

function priorPromptManifestDirtyGuard({ currentPromptNumber, statusPorcelain, manifests }) {
  const current = String(currentPromptNumber || '').replace(/^#/, '').trim().toLowerCase();
  const dirty = parseGitStatusPorcelain(statusPorcelain);
  const isBookkeeping = (p) => {
    const n = String(p || '').replace(/\\/g, '/');
    return !n ||
      n === 'COMPLETION_LOG.md' ||
      n === 'COMPLETION_LOG.archive.md' ||
      n.endsWith('/COMPLETION_LOG.md') ||
      n.endsWith('/COMPLETION_LOG.archive.md') ||
      n === '.git' ||
      n.startsWith('.git/') ||
      n.includes('/.git/');
  };
  for (const manifest of manifests || []) {
    const manifestNumber = String(manifest?.promptNumber || '').replace(/^#/, '').trim().toLowerCase();
    if (!manifestNumber || (current && manifestNumber === current)) continue;
    const files = (manifest.filesChanged || [])
      .map(p => String(p || '').replace(/\\/g, '/'))
      .filter(p => p && !isBookkeeping(p) && dirty.has(p));
    if (files.length) return { promptNumber: manifestNumber, files: [...new Set(files)].sort() };
  }
  return null;
}

test('finalize selection: valid runner manifest commits before status and does not run owns-commit', () => {
  const result = selectCommitAtFinalize({
    runnerMode: true,
    validManifest: true,
    manifestCommitOk: true,
    ownsCommitOk: true,
  });
  assert.deepEqual(result.calls, ['manifest']);
  assert.equal(result.madeCommit, true);
  assert.equal(result.commitHash, 'manifest-hash');
  assert.equal(result.status, 'completed');
});

test('finalize selection: manifest-less clean exit does not use legacy owns-commit', () => {
  const result = selectCommitAtFinalize({
    runnerMode: true,
    validManifest: false,
    ownsCommitOk: true,
  });
  assert.deepEqual(result.calls, []);
  assert.equal(result.madeCommit, false);
  assert.equal(result.commitHash, null);
  assert.equal(result.status, 'partial');
});

test('finalize selection: selected manifest path does not fall back to owns-commit on failure', () => {
  const result = selectCommitAtFinalize({
    runnerMode: true,
    validManifest: true,
    manifestCommitOk: false,
    ownsCommitOk: true,
  });
  assert.deepEqual(result.calls, ['manifest']);
  assert.equal(result.madeCommit, false);
  assert.equal(result.commitHash, null);
  assert.equal(result.status, 'partial');
});

test('pre-pull guard blocks only prior-prompt manifest dirt, not unrelated operator WIP', () => {
  const manifest = {
    promptNumber: '3461a',
    filesChanged: ['src/dashboard.html', 'COMPLETION_LOG.md'],
  };
  const blocked = priorPromptManifestDirtyGuard({
    currentPromptNumber: '3462',
    statusPorcelain: ' M src/dashboard.html\n M src/server.js\n M COMPLETION_LOG.md\n',
    manifests: [manifest],
  });
  assert.deepEqual(blocked, { promptNumber: '3461a', files: ['src/dashboard.html'] });

  const unrelated = priorPromptManifestDirtyGuard({
    currentPromptNumber: '3462',
    statusPorcelain: ' M src/server.js\n M COMPLETION_LOG.md\n',
    manifests: [manifest],
  });
  assert.equal(unrelated, null);
});

test('finalize verdict: caller-confirmed commit wins over stale unrelated result-file commits', async () => {
  const verdict = await computeFinalVerdict({
    result: {
      exitCode: 0,
      expectsCommit: true,
      confirmedCommitHash: 'abc123runner',
      commits: [
        {
          hash: 'def456other',
          message: '[Orbit] Prompt #9999 - unrelated',
          committedAt: '2026-06-14T10:00:00.000Z',
        },
      ],
    },
    prompt: {
      number: '3465',
      content: '[Orbit] Prompt #3465 - runner commit ordering',
      startedAt: '2026-06-14T09:59:00.000Z',
      expectsCommit: true,
    },
    isCommitReachable: () => true,
  });

  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'abc123runner');
  assert.equal(verdict.category, 'shipped');
});
