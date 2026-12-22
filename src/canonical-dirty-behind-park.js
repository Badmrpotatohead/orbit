import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HASH_RE = /^[a-f0-9]{40,64}$/i;

export function failureDetail(result) {
  return String(result?.stderr || result?.stdout || result?.error?.message || `git exited with status ${result?.status}`).trim();
}

export async function gitRaw(runGit, cwd, args, label, timeout = 30_000) {
  const result = await runGit(cwd, args, {
    timeout,
    label: `needs-you:${label}`,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  });
  if (result?.stdoutTruncated) throw new Error(`git ${args[0]} output was truncated`);
  if (result?.status !== 0) {
    const error = new Error(`git ${args[0]} failed: ${failureDetail(result)}`);
    error.code = result?.error?.code || result?.status || 'GIT_FAILED';
    throw error;
  }
  return String(result?.stdout || '');
}

function porcelainEntries(porcelain) {
  const entries = [];
  const tokens = String(porcelain || '').split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path = token.slice(3).replace(/\\/g, '/');
    if (path) entries.push({ path, x, y });
    if (x === 'R' || x === 'C') index += 1;
  }
  return entries;
}

const HOOKS_OFF = ['-c', 'core.hooksPath=/dev/null'];

function parkEnv(extra = {}) {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off', ...extra };
}

async function runQuiet(runGit, cwd, args, label, timeout = 30_000, extra = {}) {
  return runGit(cwd, args, {
    timeout,
    label: `needs-you:${label}`,
    env: parkEnv(extra.env),
    input: extra.input,
  });
}

function quietText(result) {
  return String(result?.stdout || '').trim();
}

function refuseClear(message, tag = null) {
  const error = new Error(message);
  error.code = 'DIRTY_CHECKOUT';
  if (tag) error.tag = tag;
  throw error;
}

// `git stash create --include-untracked` on Git 2.55 does not store untracked
// files and does not grow a third parent. Pin those bytes with a temporary
// index that is not the checkout's index, then build one stash-shaped commit
// (HEAD, index, untracked) and tag that before anything is cleared.
async function pinUntrackedCommit(runGit, cwd, untrackedPaths) {
  if (!untrackedPaths.length) return null;
  const scratch = mkdtempSync(join(tmpdir(), 'orbit-dirty-behind-'));
  const indexPath = join(scratch, 'index');
  const indexEnv = { GIT_INDEX_FILE: indexPath };
  try {
    const empty = await runQuiet(runGit, cwd, ['read-tree', '--empty'], 'park-untracked-index', 30_000, { env: indexEnv });
    if (empty?.status !== 0) refuseClear(`Could not prepare a temporary index for untracked files: ${failureDetail(empty)}`);
    for (const path of untrackedPaths) {
      const hashed = await runQuiet(runGit, cwd, [...HOOKS_OFF, 'hash-object', '-w', '--', path], 'park-untracked-hash', 30_000);
      const blob = quietText(hashed).toLowerCase();
      if (hashed?.status !== 0 || !HASH_RE.test(blob)) refuseClear(`Could not record untracked ${path} before clearing the checkout.`);
      const staged = await runQuiet(runGit, cwd, ['update-index', '--add', '--cacheinfo', '100644', blob, path], 'park-untracked-stage', 30_000, { env: indexEnv });
      if (staged?.status !== 0) refuseClear(`Could not stage untracked ${path} into the salvage commit: ${failureDetail(staged)}`);
    }
    const tree = await runQuiet(runGit, cwd, ['write-tree'], 'park-untracked-tree', 30_000, { env: indexEnv });
    const treeHash = quietText(tree).toLowerCase();
    if (tree?.status !== 0 || !HASH_RE.test(treeHash)) refuseClear(`Could not write the untracked salvage tree: ${failureDetail(tree)}`);
    const commit = await runQuiet(runGit, cwd, [...HOOKS_OFF, 'commit-tree', treeHash], 'park-untracked-commit', 30_000, {
      input: 'canonical dirty-behind untracked files\n',
    });
    const commitHash = quietText(commit).toLowerCase();
    if (commit?.status !== 0 || !HASH_RE.test(commitHash)) refuseClear(`Could not commit the untracked salvage tree: ${failureDetail(commit)}`);
    return commitHash;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function allocateDirtyTag(runGit, cwd, now) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const stem = `salvage/canonical-dirty-${stamp}`;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const name = suffix ? `${stem}-${suffix}` : stem;
    const exists = await runQuiet(runGit, cwd, ['show-ref', '--verify', '--quiet', `refs/tags/${name}`], 'park-tag-collision', 10_000);
    if (exists?.status !== 0) return name;
  }
  refuseClear('Could not allocate a unique salvage/canonical-dirty tag; the checkout was left untouched.');
  return null;
}

async function taggedCommitHolds(runGit, cwd, tag, entries, matchesHead) {
  const missing = [];
  for (const entry of entries) {
    const untracked = entry.x === '?' && entry.y === '?';
    // In a half-applied update the stash worktree tree can follow the index
    // for additions/deletions. The original tip is the exact pre-park image.
    const fromHead = matchesHead.has(entry.path);
    const deleted = !untracked && (fromHead ? entry.x === 'A' && entry.y === 'D' : entry.x === 'D' || entry.y === 'D');
    if (deleted) {
      const present = await runQuiet(runGit, cwd, ['cat-file', '-e', `${fromHead ? `${tag}^1` : tag}:${entry.path}`], 'park-verify-deletion', 15_000);
      if (present?.status === 0) missing.push(entry.path);
      continue;
    }
    const tree = untracked ? `${tag}^3` : fromHead ? `${tag}^1` : tag;
    const spec = `${tree}:${entry.path}`;
    const stored = await runQuiet(runGit, cwd, ['rev-parse', '--verify', spec], 'park-verify-blob', 15_000);
    const live = await runQuiet(runGit, cwd, ['hash-object', '--', entry.path], 'park-verify-worktree', 15_000);
    if (stored?.status !== 0 || live?.status !== 0 || quietText(stored).toLowerCase() !== quietText(live).toLowerCase()) {
      missing.push(entry.path);
    }
  }
  return missing;
}

export async function parkDirtyBehindCheckout({ projectSlug, cwd, runGit, now, preserveUntracked = [], beforeClear }) {
  const porcelain = await gitRaw(runGit, cwd, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all',
    ...(beforeClear ? ['--no-renames'] : []),
  ], 'dirty-behind-status');
  const preserved = new Set(preserveUntracked);
  const entries = porcelainEntries(porcelain)
    .filter(entry => !(entry.x === '?' && entry.y === '?' && preserved.has(entry.path)));
  if (!entries.length) return { tag: null, paths: [] };
  const tracked = entries.filter(entry => !(entry.x === '?' && entry.y === '?'));
  const untracked = entries.filter(entry => entry.x === '?' && entry.y === '?').map(entry => entry.path);
  const created = await runQuiet(runGit, cwd, [...HOOKS_OFF, 'stash', 'create'], 'dirty-behind-stash-create', 60_000);
  if (created?.status !== 0) refuseClear(`Could not create a stash commit: ${failureDetail(created)}`);
  const stash = quietText(created).toLowerCase();
  if (tracked.length && !HASH_RE.test(stash)) {
    refuseClear('Refusing to clear the checkout: git stash create did not record the tracked changes.');
  }
  const untrackedCommit = await pinUntrackedCommit(runGit, cwd, untracked);
  if (!HASH_RE.test(stash) && !untrackedCommit) {
    refuseClear('Refusing to clear the checkout: no stash commit was created for the dirty tree.');
  }
  let commit = HASH_RE.test(stash) ? stash : null;
  if (untrackedCommit) {
    const head = quietText(await runQuiet(runGit, cwd, ['rev-parse', 'HEAD'], 'park-read-head', 15_000)).toLowerCase();
    const tree = HASH_RE.test(stash)
      ? quietText(await runQuiet(runGit, cwd, ['rev-parse', `${stash}^{tree}`], 'park-stash-tree', 15_000)).toLowerCase()
      : quietText(await runQuiet(runGit, cwd, ['rev-parse', 'HEAD^{tree}'], 'park-head-tree', 15_000)).toLowerCase();
    if (!HASH_RE.test(tree) || !HASH_RE.test(head)) refuseClear('Could not read the stash commit that would be tagged.');
    let parents;
    if (HASH_RE.test(stash)) {
      const parentText = await runQuiet(runGit, cwd, ['rev-parse', `${stash}^@`], 'park-stash-parents', 15_000);
      parents = quietText(parentText).split(/\s+/).filter(parent => HASH_RE.test(parent));
      if (parentText?.status !== 0 || parents.length !== 2) refuseClear('Could not read the stash commit parents.');
    } else {
      // Git deduplicates repeated parents, even when the index matches HEAD.
      const index = await runQuiet(runGit, cwd, [...HOOKS_OFF, 'commit-tree', tree, '-p', head], 'park-clean-index-parent', 30_000, {
        input: 'canonical dirty-behind unchanged index\n',
      });
      const indexCommit = quietText(index).toLowerCase();
      if (index?.status !== 0 || !HASH_RE.test(indexCommit)) refuseClear('Could not record the unchanged index in the salvage commit.');
      parents = [head, indexCommit];
    }
    const args = [...HOOKS_OFF, 'commit-tree', tree];
    for (const parent of parents) args.push('-p', parent);
    args.push('-p', untrackedCommit);
    const wrapped = await runQuiet(runGit, cwd, args, 'park-stash-with-untracked', 30_000, {
      input: `canonical dirty-behind ${projectSlug || 'project'} ${now.toISOString()}\n`,
    });
    commit = quietText(wrapped).toLowerCase();
    if (wrapped?.status !== 0 || !HASH_RE.test(commit)) {
      refuseClear(`Could not build the salvage commit that holds untracked files: ${failureDetail(wrapped)}`);
    }
  }
  const tag = await allocateDirtyTag(runGit, cwd, now);
  const tagged = await runQuiet(runGit, cwd, [...HOOKS_OFF, 'tag', tag, commit], 'park-tag', 15_000);
  if (tagged?.status !== 0) refuseClear(`Could not tag ${tag}: ${failureDetail(tagged)}`);
  const pointed = quietText(await runQuiet(runGit, cwd, ['rev-parse', `${tag}^{commit}`], 'park-tag-tip', 15_000)).toLowerCase();
  if (pointed !== commit) refuseClear(`${tag} does not point at the salvage commit. The checkout was left untouched.`, tag);
  const matchesHead = await beforeClear?.(entries, tag) || new Set();
  const missing = await taggedCommitHolds(runGit, cwd, tag, entries, matchesHead);
  if (missing.length) {
    refuseClear(`Refusing to clear the checkout; ${tag} does not hold ${missing.join(', ')}.`, tag);
  }
  const scope = preserved.size ? ['--pathspec-from-file=-', '--pathspec-file-nul'] : [];
  const input = preserved.size ? entries.map(entry => `:(literal)${entry.path}\0`).join('') : undefined;
  const pushed = await runQuiet(runGit, cwd, [
    ...HOOKS_OFF, 'stash', 'push', '--include-untracked', '-m', `canonical-dirty-behind ${tag}`,
    ...scope,
  ], 'dirty-behind-stash-push', 60_000, { input });
  if (pushed?.status !== 0) {
    const error = new Error(`Changes are safe on ${tag}, but the checkout could not be cleared: ${failureDetail(pushed)}`);
    error.code = 'CHECKOUT_SYNC_REFUSED';
    error.tag = tag;
    throw error;
  }
  return { tag, paths: entries.map(entry => entry.path).sort() };
}
