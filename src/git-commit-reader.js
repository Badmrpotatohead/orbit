import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from './managed-child-process.js';
import { resolveGitExecution } from './git-capability.js';

// Only request commit identities. Git peels tags, resolves abbreviations and
// checks the object type without decoding a message or copying a blob.
export function createGitCommitReader({ spawnImpl = spawn, idleMs = 15_000, timeoutMs = 10_000 } = {}) {
  const sessions = new Map();
  let stopped = false;

  function open(root, identity) {
    const execution = resolveGitExecution();
    const child = spawnImpl(execution.executable || 'git', ['cat-file', '--batch-command'], {
      cwd: root, env: { ...execution.env, GIT_NO_LAZY_FETCH: '1' },
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const pending = [];
    let idle;
    const session = { identity, read, close };
    sessions.set(root, session);

    function close(error = new Error('Git object reader closed')) {
      if (sessions.get(root) !== session) return;
      sessions.delete(root);
      clearTimeout(idle);
      for (const request of pending.splice(0)) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      child.stdin.destroy();
      child.kill();
    }

    function read(spec) {
      clearTimeout(idle);
      return new Promise((resolveRequest, reject) => {
        const timer = setTimeout(() => close(new Error('Git object lookup timed out')), timeoutMs);
        pending.push({ spec, resolve: resolveRequest, reject, timer });
        child.stdin.write('info ' + spec + '\n');
      });
    }

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      const request = pending[0];
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}) commit \d+$/.exec(line);
      if (!request || (!match && line !== request.spec + ' missing' && line !== request.spec + ' ambiguous')) {
        close(new Error('Unexpected git cat-file response'));
        return;
      }
      pending.shift();
      clearTimeout(request.timer);
      request.resolve(match?.[1] ?? null);
      if (!pending.length) idle = setTimeout(close, idleMs);
    });
    lines.on('error', close);
    child.stdin.on('error', close);
    child.on('error', close);
    child.on('close', () => close(new Error('Git object reader exited')));
    return session;
  }

  return {
    async resolveCommit(cwd, revision) {
      if (!revision || /[\r\n\0]/.test(revision)) return null;
      const root = resolve(cwd);
      // Linked worktrees have a .git file, ordinary checkouts a directory.
      // The inode check also fences a checkout removed and recreated in place.
      let entry;
      try {
        entry = await stat(join(root, '.git'), { bigint: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try { entry = await stat(join(root, 'objects'), { bigint: true }); }
        catch (missing) { sessions.get(root)?.close(); throw missing; }
      }
      if (stopped) throw new Error('Git object reader shut down');
      const identity = String(entry.dev) + '/' + String(entry.ino);
      let session = sessions.get(root);
      if (session && session.identity !== identity) {
        session.close();
        session = null;
      }
      return (session || open(root, identity)).read(revision + '^{commit}');
    },
    close() {
      stopped = true;
      for (const session of sessions.values()) session.close();
    },
  };
}

export const gitCommitReader = createGitCommitReader();
