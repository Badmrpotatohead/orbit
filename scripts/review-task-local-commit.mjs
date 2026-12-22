#!/usr/bin/env node
// Operator recovery: inspect first; --import only creates a recovered ref.
// It never merges, checks out, or publishes a commit.
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function args(argv) {
  const out = { import: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--import' || key === '--q1200') out[key.slice(2)] = true;
    else if (key.startsWith('--') && argv[i + 1]) out[key.slice(2)] = argv[++i];
    else throw new Error(`Unknown or incomplete option: ${key}`);
  }
  if (out.q1200) Object.assign(out, {
    queue: '1200', prompt: '58b', baseline: '3c5906b', commit: '8791c0b',
  });
  for (const key of ['repo', 'worktree', 'queue', 'prompt', 'baseline', 'commit']) {
    if (!out[key]) throw new Error(`--${key} is required`);
  }
  if (!/^\d+$/.test(out.queue) || !/^[a-z0-9]+$/i.test(out.prompt)
    || !/^[a-f0-9]{7,64}$/i.test(out.baseline) || !/^[a-f0-9]{7,64}$/i.test(out.commit)) {
    throw new Error('Invalid queue, prompt, baseline, or commit');
  }
  return out;
}

function git(cwd, argv, { encoding = 'utf8' } = {}) {
  return execFileSync('git', argv, { cwd, encoding, stdio: ['ignore', 'pipe', 'pipe'] });
}

function one(cwd, argv) { return String(git(cwd, argv)).trim(); }
function paths(cwd, argv) { return String(git(cwd, argv)).split(/\r?\n/).filter(Boolean).sort(); }
function samePaths(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function inspect(options) {
  const repository = realpathSync.native(resolve(options.repo));
  const worktree = realpathSync.native(resolve(options.worktree));
  const repoTop = realpathSync.native(one(repository, ['rev-parse', '--show-toplevel']));
  if (repository !== repoTop) throw new Error('Repository root is not the authoritative checkout');
  const ref = `refs/orbit/recovered/q${options.queue}`;
  const baseline = one(repository, ['rev-parse', '--verify', `${options.baseline}^{commit}`]);
  const local = join(worktree, '.orbit', 'tmp', 'commit-repo');
  const copied = join(repository, '.orbit', 'recovery', `q${options.queue}-commit-repo`);
  let source = repository;
  try { one(repository, ['cat-file', '-e', `${options.commit}^{commit}`]); }
  catch {
    source = [copied, local].find(path => existsSync(join(path, '.git')));
    if (!source) throw new Error('Commit is absent from the authoritative repo and no preserved task-local repo exists');
  }
  const commit = one(source, ['rev-parse', '--verify', `${options.commit}^{commit}`]);
  const parentLine = one(source, ['rev-list', '--parents', '-n', '1', commit]).split(' ');
  if (parentLine.length !== 2 || parentLine[1] !== baseline) throw new Error('Commit has an unexpected parent');
  const subject = one(source, ['show', '-s', '--format=%s', commit]);
  if (!new RegExp(`(?:^|\\W)#${options.prompt}(?![a-z0-9])`, 'i').test(subject)) throw new Error('Commit subject does not attribute the requested prompt');
  const tree = one(source, ['rev-parse', `${commit}^{tree}`]);
  const changed = paths(source, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]);
  if (!changed.length) throw new Error('Commit contains no changed paths');
  const tracked = paths(worktree, ['diff', '--name-only', baseline, '--']);
  const untracked = paths(worktree, ['ls-files', '--others', '--exclude-standard']);
  const owned = [...new Set([...tracked, ...untracked].filter(path => !path.startsWith('.orbit/')))].sort();
  if (!samePaths(changed, owned)) throw new Error(`Owned diff paths disagree: commit=${changed.join(',')} worktree=${owned.join(',')}`);
  for (const path of changed) {
    let blob = null;
    try { blob = one(source, ['rev-parse', `${commit}:${path}`]); } catch { /* deletion */ }
    const workingPath = join(worktree, path);
    if (!blob && existsSync(workingPath)) throw new Error(`Deletion does not match worktree: ${path}`);
    if (blob && (!existsSync(workingPath) || one(worktree, ['hash-object', '--', path]) !== blob)) {
      throw new Error(`Committed content does not match owned worktree diff: ${path}`);
    }
  }
  let existingRef = null;
  try { existingRef = one(repository, ['rev-parse', '--verify', ref]); } catch { /* no preserved ref */ }
  if (existingRef && existingRef !== commit) throw new Error(`Recovered ref already points elsewhere: ${existingRef}`);
  return { repository, worktree, source, ref, commit, baseline, tree, subject, ownedPaths: changed, existingRef };
}

export function reviewTaskLocalCommit(options) {
  const evidence = inspect(options);
  if (options.import && evidence.source !== evidence.repository) {
    git(evidence.repository, ['fetch', '--no-tags', evidence.source, evidence.commit]);
    if (one(evidence.repository, ['rev-parse', '--verify', `${evidence.commit}^{commit}`]) !== evidence.commit
      || one(evidence.repository, ['rev-parse', `${evidence.commit}^{tree}`]) !== evidence.tree) {
      throw new Error('Imported object does not match inspected commit and tree');
    }
  }
  if (options.import && !evidence.existingRef) {
    git(evidence.repository, ['update-ref', evidence.ref, evidence.commit, '']);
  }
  return {
    ...evidence,
    imported: options.import && !evidence.existingRef,
    review: `git -C ${JSON.stringify(evidence.repository)} diff ${evidence.baseline} ${evidence.ref}`,
    disposition: options.import || evidence.existingRef ? 'preserved-for-review' : 'validated-import-available',
  };
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try { console.log(JSON.stringify(reviewTaskLocalCommit(args(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error(`Recovery refused: ${error.message}`); process.exitCode = 1; }
}
