import { copyFileSync, existsSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isOrbitWorktreeScaffoldPath } from './worktree-scaffold-paths.js';

// One sequence for the synchronous provisioning worker and asynchronous cleanup.
// Snapshot the original index AND the overlay: add -A alone loses staged bytes
// when the working copy has changed again. No real index or HEAD is written here.
export function* poolContentProof({ worktreePath, canonicalRef, paths, tip, message }) {
  function* git(args, options = {}) {
    const result = yield { args, options: { retainFullOutput: true, trimOutput: false, ...options } };
    if (!result?.ok || result.stdoutTruncated) {
      throw new Error(`Pool content proof failed (${args[0]}): ${result?.stderr || 'incomplete Git output'}; refusing the destructive reset. Preserve the slot and retry after repairing Git access.`);
    }
    return String(result.stdout || '').trim();
  }
  const canonical = yield* git(['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
  const indexLocation = yield* git(['rev-parse', '--git-path', 'index']);
  const realIndex = resolve(worktreePath, indexLocation);
  const temporaryIndex = `${realIndex}.orbit-content-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const pathspec = `${temporaryIndex}.paths`;
  const env = { GIT_INDEX_FILE: temporaryIndex, GIT_LITERAL_PATHSPECS: '1' };
  try {
    if (existsSync(realIndex)) copyFileSync(realIndex, temporaryIndex);
    else yield* git(['read-tree', tip || canonical], { env });
    const indexTree = yield* git(['write-tree'], { env });
    // `paths` is the slot's `status --porcelain -z --untracked-files=all` list:
    // tracked changes (incl. staged deletions and rename sources) plus untracked
    // NON-ignored files. Two shapes made a plain `add -A` exit non-zero (#8334):
    // - A path absent from the working tree (staged deletion, rename source) may
    //   also be absent from the index, and `add` rejects a pathspec matching
    //   nothing. Its staged state is already in indexTree; the working copy
    //   holds no bytes for it. Absent paths are therefore only dropped from the
    //   temporary index (literal paths; an already-absent one is a no-op), which
    //   is exactly what `add -A` would have recorded for them.
    // - A tracked file under a .gitignore'd directory makes `add` refuse with
    //   "paths are ignored". `--force` is safe because status never lists
    //   untracked ignored files; the only extra bytes it can admit are an
    //   ignored file re-created at a listed path, which over-captures (preserves
    //   more), never less. Every byte on disk at a listed path still lands in
    //   worktreeTree, so the uniqueness comparison sees all of it.
    const present = [];
    const absent = [];
    for (const path of paths) {
      let exists = true;
      try { lstatSync(resolve(worktreePath, path)); } catch (error) {
        exists = !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR');
      }
      (exists ? present : absent).push(path);
    }
    if (absent.length) {
      yield* git(['update-index', '-z', '--force-remove', '--stdin'], { env, input: absent.join('\0') + '\0' });
    }
    if (present.length) {
      writeFileSync(pathspec, present.join('\0') + '\0');
      yield* git(['add', '-A', '--force', '--pathspec-file-nul', `--pathspec-from-file=${pathspec}`], { env });
    }
    const worktreeTree = yield* git(['write-tree'], { env });
    const history = yield* git(['rev-list', '--objects', '--no-object-names', canonical]);
    const known = new Set(history.split(/\r?\n/));
    const unique = new Set();
    for (const tree of new Set([indexTree, worktreeTree])) {
      const listed = yield* git(['ls-tree', '-r', '-z', tree]);
      for (const entry of listed.split('\0').filter(Boolean)) {
        const match = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]*)$/.exec(entry);
        if (!match) throw new Error('Pool content proof received an invalid tree entry; inspect the slot index.');
        if (!isOrbitWorktreeScaffoldPath(match[4]) && !known.has(match[3])) unique.add(match[3]);
      }
    }
    if (!unique.size) return { unique: false, canonical };
    // Keep both snapshots reachable. The final tree is the live working copy;
    // its first parent holds the original staged bytes, even if now deleted.
    const indexCommit = yield* git(['commit-tree', indexTree, '-p', tip || canonical, '-m', `${message} (index)`]);
    const commit = yield* git(['commit-tree', worktreeTree, '-p', indexCommit, '-m', message]);
    return { unique: true, canonical, commit, uniqueObjects: unique.size };
  } finally {
    for (const path of [temporaryIndex, `${temporaryIndex}.lock`, pathspec]) {
      try { unlinkSync(path); } catch { /* completed commands own only these temporary files */ }
    }
  }
}

export function provePoolContentSync(options) {
  const steps = poolContentProof(options);
  let step = steps.next();
  try {
    while (!step.done) step = steps.next(options.runGit(options.worktreePath, step.value.args, step.value.options));
    return step.value;
  } finally { steps.return(); }
}

export async function provePoolContentAsync(options) {
  const steps = poolContentProof(options);
  let step = steps.next();
  try {
    while (!step.done) step = steps.next(await options.runGit(options.worktreePath, step.value.args, step.value.options));
    return step.value;
  } finally { steps.return(); }
}
