import { resolve } from 'node:path';
import { runGitInWorker } from './git-executor.js';
import { withStashOperationLock } from './stash-restore-engine.js';

const paths = text => String(text || '').split('\0').filter(Boolean);
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
function collidingPaths(untracked, incoming) {
  const files = new Set(incoming.map(pathKey));
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    while (parts.pop() && parts.length) directories.add(parts.join('/'));
  }
  return untracked.filter(file => {
    const normalized = pathKey(file);
    if (directories.has(normalized)) return true;
    const parts = normalized.split('/');
    do { if (files.has(parts.join('/'))) return true; } while (parts.pop() && parts.length);
    return false;
  });
}

// Keep the operation independent of the HTTP connection. Repeated clicks and
// reopened tabs observe the same child instead of starting another update.
export function createGitTabUpdates() {
  const operations = new Map();
  const key = cwd => process.platform === 'win32' ? resolve(cwd).toLowerCase() : resolve(cwd);
  return {
    get: cwd => operations.get(key(cwd)) || null,
    start(cwd, options = {}) {
      const previous = operations.get(key(cwd));
      if (previous?.state === 'running') return previous;
      const operation = { state: 'running', message: 'Updating… checking for updates' };
      operations.set(key(cwd), operation);
      operation.done = updateGitTab({ cwd, ...options, progress: message => { operation.message = message; } })
        .then(result => Object.assign(operation, result, { state: result.ok ? 'succeeded' : 'failed' }))
        .catch(error => Object.assign(operation, { state: 'failed', ok: false,
          message: 'The update needs attention; open Advanced to review the details.', details: String(error?.message || error) }))
        .finally(() => options.onSettled?.());
      return operation;
    },
  };
}

export function publicGitUpdate(operation) {
  if (!operation) return null;
  const { done, ...payload } = operation;
  return payload;
}

export async function updateGitTab({ cwd, branch, progress = () => {},
  execute = (args, input) => runGitInWorker(cwd, args, {
    waitForExit: true, lane: 'interactive', label: 'git-tab-update', input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' },
  }),
}) {
  return withStashOperationLock(cwd, async () => {
    let savedSha = '';
    const savedShas = [];
    const applied = new Set();
    const attempted = new Set();
    let restored = false;
    const git = async (args, input, optional = false) => {
      const result = await execute(args, input);
      if (!optional && (result.status ?? result.code) !== 0) {
        throw new Error(String(result.stderr || result.stdout || result.error?.message || 'Git could not finish the update.'));
      }
      return String(result.stdout || '');
    };
    try {
      // Fetch first so collision selection uses the actual incoming tree. No
      // untracked directory is swept into a stash just because it exists.
      await git(branch ? ['fetch', 'origin', branch] : ['fetch']);
      const target = branch ? 'FETCH_HEAD' : (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
      const incoming = paths(await git(['ls-tree', '-r', '--name-only', '-z', target]));
      const tracked = paths(await git(['diff', '--no-renames', '--name-only', '-z', 'HEAD']));
      // Include ignored collision paths: Git may otherwise overwrite those
      // silently. Only selected paths are read into the saved snapshot.
      const untracked = paths(await git(['ls-files', '--others', '-z']));
      const selected = collidingPaths(untracked, incoming);
      const save = async (args, input) => {
        const before = (await git(['rev-parse', '--verify', '--quiet', 'refs/stash'], undefined, true)).trim();
        try {
          await git(args, input);
        } finally {
          const after = (await git(['rev-parse', '--verify', '--quiet', 'refs/stash'], undefined, true)).trim();
          if (after && after !== before) { savedSha = after; savedShas.push(after); }
        }
      };
      if (tracked.length || selected.length) progress('Updating… keeping your changes safe');
      // Git rejects pathspecs for staged deletions (including rename sources).
      // Its tracked-only save handles those without traversing untracked folders.
      if (tracked.length) await save(['stash', 'push', '-m', '[orbit-autostash origin=git-tab-update] tracked changes']);
      if (selected.length) await save(['stash', 'push', '--all', '-m', '[orbit-autostash origin=git-tab-update] incoming collisions',
        '--pathspec-from-file=-', '--pathspec-file-nul'], `${selected.map(file => `:(literal)${file}`).join('\0')}\0`);
      progress('Updating… downloading and applying project files');
      await git(['merge', '--no-edit', target]);
      if (savedShas.length) {
        progress('Updating… putting your changes back');
        for (const sha of savedShas) {
          savedSha = sha;
          attempted.add(sha);
          await git(['stash', 'apply', '--index', sha]);
          applied.add(sha);
        }
        restored = true;
        // Keep every saved object until all restoration has succeeded, then
        // locate each exact object again before dropping its stack entry.
        for (const sha of savedShas) {
          const list = await git(['stash', 'list', '--format=%gd%x1f%H']);
          const ref = list.split(/\r?\n/).map(row => row.split('\x1f')).find(row => row[1] === sha)?.[0];
          if (ref && /^stash@\{\d+\}$/.test(ref)) await git(['stash', 'drop', ref]);
        }
      }
      return { ok: true, message: 'Your project is up to date; your local changes are safe.' };
    } catch (error) {
      // Put work back after a failed merge when possible, but never apply it
      // against an unresolved merge. Retain the snapshot on every failure.
      if (savedShas.length && !restored) {
        try {
          const unresolved = await git(['diff', '--name-only', '--diff-filter=U']);
          if (!unresolved.trim()) {
            for (const sha of savedShas) {
              if (attempted.has(sha)) continue;
              savedSha = sha;
              attempted.add(sha);
              await git(['stash', 'apply', '--index', sha]);
              applied.add(sha);
            }
            restored = savedShas.every(sha => applied.has(sha));
          }
        } catch { /* Both versions remain in Git and the saved snapshots. */ }
      }
      return { ok: false, savedSha, savedShas, restored,
        message: savedSha && !restored
          ? 'Your changes are safely saved; open Advanced to review both versions and finish the update.'
          : 'The update needs attention; open Advanced to review the details.',
        details: String(error?.message || error) };
    }
  }).then(result => result?.code === 'STASH_BUSY'
    ? { ok: false, message: 'Another update is still working; try again when it finishes.' } : result);
}
