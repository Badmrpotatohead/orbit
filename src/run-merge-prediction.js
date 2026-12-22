import { defaultRunGitAsync } from './worktree-run-isolation.js';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unknown = { status: 'unknown' };

function waitingForMerge(item) {
  return item.queueRowId != null && !item.integratedCommitHash &&
    (item.finalState === 'PENDING_INTEGRATION' || item.terminalReason?.state === 'PENDING_INTEGRATION' ||
     ['pending_integration', 'finalizing', 'verifying', 'finalizing_blocked'].includes(item.status));
}

// One instance per queue-feed worker. The worker processes snapshots serially.
export function createMergePredictions(runGit = defaultRunGitAsync) {
  const cache = new Map();
  let supported;
  const git = (cwd, args) => runGit(cwd, args, {
    trimOutput: false, retainFullOutput: true, env: { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });

  async function predict(id, cwd, readOwnership) {
    try {
      const owner = readOwnership(id);
      if (!cwd || !owner?.runBranch || !owner.canonicalRef) return unknown;
      if (supported == null) {
        const probe = await git(cwd, ['--version']);
        const version = probe.ok && /git version (\d+)\.(\d+)/.exec(probe.stdout);
        if (!version) return unknown;
        supported = +version[1] > 2 || (+version[1] === 2 && +version[2] >= 38);
      }
      if (!supported) return unknown;

      const ref = branch => branch.startsWith('refs/') ? branch : 'refs/heads/' + branch;
      const tips = await git(cwd, ['rev-parse', '--is-shallow-repository',
        ref(owner.canonicalRef) + '^{commit}', ref(owner.runBranch) + '^{commit}']);
      const [shallow, canonical, run] = tips.stdout.trim().split(/\r?\n/);
      if (!tips.ok || shallow !== 'false' || !oid.test(canonical) || !oid.test(run)) return unknown;
      const previous = cache.get(id);
      if (previous?.cwd === cwd && previous.canonical === canonical && previous.run === run) return previous.result;

      const merge = await git(cwd, ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', canonical, run]);
      const fields = merge.stdout.split('\0');
      if (merge.stdoutTruncated || fields.pop() !== '' || !oid.test(fields.shift())) return unknown;
      let result;
      if (merge.status === 0) result = { status: 'clean' };
      else if (merge.status === 1 && fields.every(Boolean)) result = { status: 'conflicted', paths: fields };
      else return unknown;
      cache.set(id, { cwd, canonical, run, result });
      return result;
    } catch {
      return unknown;
    }
  }

  return async function attach(items, projects, readOwnership) {
    const waiting = items.filter(waitingForMerge);
    const ids = new Set(waiting.map(item => item.queueRowId));
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    for (const item of waiting) {
      item.mergePrediction = await predict(item.queueRowId, projects[item.project]?.path, readOwnership);
    }
  };
}
