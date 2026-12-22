import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnAgent } from './spawn-helpers.js';
import { guardCanonicalStashRestore } from './stale-overlay-guard.js';

const STASH_REF_RE = /^stash@\{\d+\}$/;
const STASH_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const operationLocks = new Set();

function normalizeStatus(result) {
  return {
    status: Number.isFinite(result?.status) ? result.status : (Number.isFinite(result?.code) ? result.code : -1),
    code: Number.isFinite(result?.code) ? result.code : (Number.isFinite(result?.status) ? result.status : -1),
    stdout: String(result?.stdout || ''),
    stderr: String(result?.stderr || ''),
    error: result?.error,
  };
}

async function defaultRunGit(projectPath, args, timeoutMs = 30_000, stdin) {
  try {
    const r = await spawnAgent({
      cmd: 'git',
      args,
      cwd: projectPath,
      projectRoot: projectPath,
      timeoutMs,
      label: `git-stash-restore:${args[0] || 'op'}`,
      ...(stdin !== undefined ? { stdin } : {}),
    });
    return normalizeStatus({ status: r.code, code: r.code, stdout: r.stdout, stderr: r.stderr });
  } catch (err) {
    return normalizeStatus({ status: -1, code: -1, stdout: '', stderr: String(err?.message || err), error: err });
  }
}

function failure(code, fields = {}) {
  return {
    success: false,
    code,
    conflictedFiles: [],
    unsupportedFiles: [],
    unsafeUntrackedFiles: [],
    restoredFiles: [],
    ...fields,
  };
}

function parseZ(text) {
  return String(text || '').split('\0').filter(Boolean);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function writeTempFile(tempRoot, rel, content = '') {
  const path = join(tempRoot, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

function safeWorktreePath(projectPath, relPath) {
  const full = resolve(projectPath, relPath);
  const root = resolve(projectPath);
  if (full !== root && !full.startsWith(root + '\\') && !full.startsWith(root + '/')) {
    throw new Error(`Unsafe stash path outside project: ${relPath}`);
  }
  return full;
}

async function gitText(runGit, args, timeoutMs = 30_000, stdin) {
  const result = normalizeStatus(await runGit(args, timeoutMs, stdin));
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `git ${args.join(' ')} failed`).trim());
  }
  return result.stdout;
}

async function gitBlobOrEmpty(runGit, spec) {
  const result = normalizeStatus(await runGit(['show', spec], 30_000));
  if (result.status === 0) return result.stdout;
  return '';
}

async function hasTree(runGit, ref) {
  const result = normalizeStatus(await runGit(['rev-parse', '--verify', '--quiet', ref], 10_000));
  return result.status === 0;
}

async function resolveStashBySha(runGit, stashRef = null) {
  const requested = stashRef || 'stash@{0}';
  const sha = (await gitText(runGit, ['rev-parse', '--verify', `${requested}^{commit}`], 10_000)).trim().toLowerCase();
  const list = await gitText(runGit, ['stash', 'list', '--format=%gd%x1f%H'], 10_000);
  const match = list.split(/\r?\n/)
    .map(line => {
      const [ref, hash] = line.split('\x1f');
      return { ref: String(ref || '').trim(), sha: String(hash || '').trim().toLowerCase() };
    })
    .find(item => item.sha === sha && STASH_REF_RE.test(item.ref));
  if (!match) {
    throw new Error(`Resolved stash ${requested} (${sha}) is no longer in the stash stack.`);
  }
  return match;
}

async function classifyTrackedChanges(runGit, baseRef, stashSha) {
  const nameStatus = parseZ(await gitText(runGit, ['diff', '--name-status', '-z', '--find-renames', '--find-copies', baseRef, stashSha], 30_000));
  const entries = [];
  const unsupported = [];
  for (let i = 0; i < nameStatus.length; i += 1) {
    const status = nameStatus[i];
    const type = status[0];
    if (type === 'R' || type === 'C') {
      const oldPath = nameStatus[i + 1];
      const newPath = nameStatus[i + 2];
      unsupported.push(newPath || oldPath);
      i += 2;
      continue;
    }
    const path = nameStatus[i + 1];
    i += 1;
    if (!path) continue;
    if (type === 'D') {
      unsupported.push(path);
      continue;
    }
    if (type !== 'M' && type !== 'A') {
      unsupported.push(path);
      continue;
    }
    entries.push({ status: type, path });
  }

  const binary = [];
  const numstat = String(await gitText(runGit, ['diff', '--numstat', '-z', baseRef, stashSha], 30_000));
  const parts = parseZ(numstat);
  for (const part of parts) {
    const [added, deleted, path] = part.split('\t');
    if (added === '-' || deleted === '-') binary.push(path);
  }
  return {
    entries: entries.filter(entry => !binary.includes(entry.path)),
    unsupported: unique([...unsupported, ...binary]),
  };
}

async function analyzeTrackedEntry({ runGit, projectPath, tempRoot, baseRef, stashSha, entry }) {
  const worktreePath = safeWorktreePath(projectPath, entry.path);
  const baseText = await gitBlobOrEmpty(runGit, `${baseRef}:${entry.path}`);
  const theirsText = await gitBlobOrEmpty(runGit, `${stashSha}:${entry.path}`);
  const oursText = existsSync(worktreePath) && statSync(worktreePath).isFile()
    ? readFileSync(worktreePath, 'utf8')
    : '';

  const basePath = writeTempFile(tempRoot, `base/${entry.path}`, baseText);
  const oursPath = writeTempFile(tempRoot, `ours/${entry.path}`, oursText);
  const theirsPath = writeTempFile(tempRoot, `theirs/${entry.path}`, theirsText);
  const merge = normalizeStatus(await runGit(['merge-file', '-p', oursPath, basePath, theirsPath], 30_000));
  if (merge.status !== 0) {
    return { conflict: entry.path };
  }
  return { path: entry.path, content: merge.stdout };
}

async function analyzeUntrackedFiles({ runGit, projectPath, stashSha }) {
  if (!await hasTree(runGit, `${stashSha}^3`)) {
    return { files: [], unsafe: [], unsupported: [] };
  }
  const files = parseZ(await gitText(runGit, ['ls-tree', '-r', '-z', '--name-only', `${stashSha}^3`], 10_000));
  const unsafe = [];
  const restorable = [];
  const unsupported = [];
  for (const file of files) {
    const dest = safeWorktreePath(projectPath, file);
    if (existsSync(dest)) {
      unsafe.push(file);
    } else {
      const content = await gitBlobOrEmpty(runGit, `${stashSha}^3:${file}`);
      if (content.includes('\0')) {
        unsupported.push(file);
        continue;
      }
      restorable.push({
        path: file,
        content,
      });
    }
  }
  return { files: restorable, unsafe, unsupported };
}

export function isStashOperationLocked(projectPath) {
  return operationLocks.has(resolve(projectPath));
}

export async function withStashOperationLock(projectPath, fn) {
  const key = resolve(projectPath);
  if (operationLocks.has(key)) {
    return failure('STASH_BUSY', {
      error: 'Another stash operation is already running.',
      message: 'Another stash operation is already running.',
    });
  }
  operationLocks.add(key);
  try {
    return await fn();
  } finally {
    operationLocks.delete(key);
  }
}

export async function restoreStashTransactionally({
  projectPath,
  stashRef = null,
  runGit: providedRunGit = null,
  guardContext = 'stash-restore',
  onStalePark = null,
} = {}) {
  const cwd = resolve(projectPath || '');
  const runGit = providedRunGit
    ? (args, timeoutMs, stdin) => providedRunGit(args, timeoutMs, stdin)
    : (args, timeoutMs, stdin) => defaultRunGit(cwd, args, timeoutMs, stdin);
  let resolvedStash;
  try {
    resolvedStash = await resolveStashBySha(runGit, stashRef);
  } catch (err) {
    return failure('STASH_NOT_FOUND', {
      error: err?.message || 'Stash not found.',
      message: err?.message || 'Stash not found.',
      stashRef: stashRef || 'stash@{0}',
      stashSha: '',
    });
  }

  const { ref, sha } = resolvedStash;
  const guard = await guardCanonicalStashRestore({
    runGit,
    stashRef: ref,
    stashSha: sha,
    context: guardContext,
    projectRoot: cwd,
    notify: onStalePark,
  });
  if (!guard.ok) {
    return failure('STASH_BASE_CHECK_FAILED', {
      stashRef: ref,
      stashSha: sha,
      error: `Stash base safety check failed: ${guard.error}`,
      message: `Stash base safety check failed: ${guard.error}`,
    });
  }
  if (!guard.apply) {
    return {
      success: true,
      code: 'STALE_OVERLAY_PARKED',
      applied: false,
      parked: true,
      restoredFiles: [],
      conflictedFiles: [],
      unsupportedFiles: [],
      unsafeUntrackedFiles: [],
      ...guard,
    };
  }
  const baseRef = `${sha}^1`;
  const tempRoot = mkdtempSync(join(tmpdir(), 'orbit-stash-restore-'));
  try {
    const tracked = await classifyTrackedChanges(runGit, baseRef, sha);
    if (tracked.unsupported.length > 0) {
      return failure('STASH_UNSUPPORTED', {
        unsupportedFiles: tracked.unsupported,
        stashRef: ref,
        stashSha: sha,
        error: 'Stash contains unsupported binary, delete, rename, or copy changes.',
        message: 'Stash contains unsupported binary, delete, rename, or copy changes.',
      });
    }

    const mergedTracked = [];
    const conflictedFiles = [];
    for (const entry of tracked.entries) {
      const analyzed = await analyzeTrackedEntry({ runGit, projectPath: cwd, tempRoot, baseRef, stashSha: sha, entry });
      if (analyzed.conflict) conflictedFiles.push(analyzed.conflict);
      else mergedTracked.push(analyzed);
    }
    if (conflictedFiles.length > 0) {
      return failure('STASH_CONFLICT', {
        conflictedFiles,
        stashRef: ref,
        stashSha: sha,
        error: 'Stash restore has content conflicts.',
        message: 'Stash restore has content conflicts.',
      });
    }

    const untracked = await analyzeUntrackedFiles({ runGit, projectPath: cwd, stashSha: sha });
    if (untracked.unsafe.length > 0) {
      return failure('STASH_UNTRACKED_UNSAFE', {
        unsafeUntrackedFiles: untracked.unsafe,
        stashRef: ref,
        stashSha: sha,
        error: 'Stash contains untracked files that already exist in the working tree.',
        message: 'Stash contains untracked files that already exist in the working tree.',
      });
    }
    if (untracked.unsupported.length > 0) {
      return failure('STASH_UNSUPPORTED', {
        unsupportedFiles: untracked.unsupported,
        stashRef: ref,
        stashSha: sha,
        error: 'Stash contains unsupported untracked binary files.',
        message: 'Stash contains unsupported untracked binary files.',
      });
    }

    const stillCurrent = await resolveStashBySha(runGit, ref);
    if (stillCurrent.sha !== sha) {
      return failure('STASH_NOT_FOUND', {
        stashRef: ref,
        stashSha: sha,
        error: 'Stash moved before restore could be applied.',
        message: 'Stash moved before restore could be applied.',
      });
    }

    const restoredFiles = [];
    for (const file of mergedTracked) {
      const dest = safeWorktreePath(cwd, file.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.content, 'utf8');
      restoredFiles.push(file.path);
    }
    for (const file of untracked.files) {
      const dest = safeWorktreePath(cwd, file.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.content, 'utf8');
      restoredFiles.push(file.path);
    }

    const drop = normalizeStatus(await runGit(['stash', 'drop', ref], 10_000));
    if (drop.status !== 0) {
      return failure('STASH_UNSUPPORTED', {
        stashRef: ref,
        stashSha: sha,
        restoredFiles,
        error: (drop.stderr || drop.stdout || 'Stash restored but drop failed.').trim(),
        message: (drop.stderr || drop.stdout || 'Stash restored but drop failed.').trim(),
      });
    }

    return {
      success: true,
      applied: true,
      code: 'OK',
      stashRef: ref,
      stashSha: sha,
      restoredFiles,
      conflictedFiles: [],
      unsupportedFiles: [],
      unsafeUntrackedFiles: [],
      stdout: `Restored ${restoredFiles.length} file(s) from ${ref}.`,
      stderr: '',
      exit_code: 0,
    };
  } catch (err) {
    return failure('STASH_UNSUPPORTED', {
      stashRef: ref,
      stashSha: sha,
      error: err?.message || 'Stash restore failed.',
      message: err?.message || 'Stash restore failed.',
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function looksLikeStashSha(value) {
  return STASH_SHA_RE.test(String(value || '').trim());
}
