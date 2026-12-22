// Read-only projection of session branch backlog. This module deliberately
// contains no mutation-capable Git command: it only inventories evidence for
// the eventual integration surface.

import { execFileSync } from './instrumented-child-process.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const HASH_RE = /^[a-f0-9]{40,64}$/i;

function git(root, args, { input = undefined } = {}) {
  try {
    return String(execFileSync('git', args, {
      cwd: root,
      input,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }) || '').trim();
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

function lines(value) {
  return String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function configuredCanonicalBranch(project = {}) {
  return String(project?.settings?.worktree?.canonicalBranch
    || project?.worktree?.canonicalBranch
    || project?.canonicalBranch
    || project?.canonical_branch
    || project?.defaultBranch
    || project?.default_branch
    || '').trim().replace(/^refs\/heads\//, '');
}

function sessionIdentity(ref) {
  const branch = String(ref || '').replace(/^refs\/heads\//, '');
  if (branch.startsWith('session/')) {
    const [, kind = 'session', ...rest] = branch.split('/');
    return { name: branch, kind, sessionId: rest.join('/') || null };
  }
  const name = String(ref || '').replace(/^refs\/salvage\//, '');
  const match = name.match(/^session-([^-]+)-(.*)$/);
  return {
    name,
    kind: match?.[1] || 'session',
    sessionId: match?.[2] || null,
  };
}

function parseRefRows(value) {
  return lines(value).map(line => {
    const [ref, rawTip, lastCommitDate = '', worktreePath = ''] = line.split('\t');
    return {
      ref,
      tip: String(rawTip || '').toLowerCase(),
      lastCommitDate: lastCommitDate || null,
      worktreePath: worktreePath || null,
    };
  }).filter(row => row.ref && HASH_RE.test(row.tip));
}

function collectReachableCommits(tip, parentsByCommit) {
  const commits = new Set();
  const pending = [tip];
  while (pending.length) {
    const commit = pending.pop();
    if (commits.has(commit) || !parentsByCommit.has(commit)) continue;
    commits.add(commit);
    pending.push(...parentsByCommit.get(commit));
  }
  return commits;
}

function parseNameLists(value) {
  const pathsByCommit = new Map();
  let current = null;
  for (const line of String(value || '').split(/\r?\n/)) {
    const marker = line.match(/^@@([a-f0-9]{40,64})$/i);
    if (marker) {
      current = marker[1].toLowerCase();
      if (!pathsByCommit.has(current)) pathsByCommit.set(current, new Set());
      continue;
    }
    if (current && line.trim()) pathsByCommit.get(current).add(line.trim());
  }
  return pathsByCommit;
}

/**
 * Inspect all session heads and session salvage refs in bounded, read-only
 * batches. The ref pass obtains all candidates at once; the revision pass
 * obtains the shared ahead graph at once; diff-tree then receives every ahead
 * commit through one stdin batch. There is never a Git spawn per branch.
 */
export function inspectSessionBranchBacklog({ projectSlug, project } = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path || !existsSync(projectRoot)) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);

  const configured = configuredCanonicalBranch(project);
  const canonicalCandidates = [...new Set([configured, 'main', 'master'].filter(Boolean))];
  const refRows = parseRefRows(git(projectRoot, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)%09%(worktreepath)',
    'refs/heads/session/',
    'refs/salvage/',
    ...canonicalCandidates.map(branch => `refs/heads/${branch}`),
  ]));
  const canonical = canonicalCandidates
    .map(branch => refRows.find(row => row.ref === `refs/heads/${branch}`))
    .find(Boolean);
  if (!canonical) return { project: projectSlug || null, canonicalBranch: configured || null, branches: [] };

  const candidates = refRows.filter(row => row.ref.startsWith('refs/heads/session/') || row.ref.startsWith('refs/salvage/session-'));
  if (!candidates.length) return { project: projectSlug || null, canonicalBranch: canonical.ref.replace(/^refs\/heads\//, ''), branches: [] };

  const uniqueTips = [...new Set(candidates.map(row => row.tip))];
  const revisionRows = lines(git(projectRoot, ['rev-list', '--parents', '--stdin'], {
    input: `${uniqueTips.map(tip => `${canonical.tip}..${tip}`).join('\n')}\n`,
  }));
  const parentsByCommit = new Map(revisionRows.map(line => {
    const [commit, ...parents] = line.split(/\s+/).map(value => value.toLowerCase());
    return [commit, parents.filter(parent => HASH_RE.test(parent))];
  }).filter(([commit]) => HASH_RE.test(commit)));
  const commitsByTip = new Map(uniqueTips.map(tip => [tip, collectReachableCommits(tip, parentsByCommit)]));
  const aheadCommits = [...new Set([...commitsByTip.values()].flatMap(commits => [...commits]))];
  const pathsByCommit = aheadCommits.length
    ? parseNameLists(git(projectRoot, ['diff-tree', '--stdin', '-r', '--name-only', '--pretty=format:@@%H'], {
      input: `${aheadCommits.join('\n')}\n`,
    }))
    : new Map();

  const branches = candidates
    .filter(row => !row.worktreePath)
    .map(row => {
      const commits = commitsByTip.get(row.tip) || new Set();
      const paths = new Set([...commits].flatMap(commit => [...(pathsByCommit.get(commit) || [])]));
      const identity = sessionIdentity(row.ref);
      const fullyMerged = commits.size === 0;
      return {
        ref: row.ref,
        name: identity.name,
        source: row.ref.startsWith('refs/salvage/') ? 'salvage_ref' : 'branch',
        kind: identity.kind,
        sessionId: identity.sessionId,
        tip: row.tip,
        commitsAhead: commits.size,
        lastCommitDate: row.lastCommitDate,
        touchedFileCount: paths.size,
        fullyMerged,
        safeToDelete: fullyMerged,
      };
    })
    .sort((left, right) => String(left.lastCommitDate || '').localeCompare(String(right.lastCommitDate || '')) || left.ref.localeCompare(right.ref));

  return {
    project: projectSlug || null,
    canonicalBranch: canonical.ref.replace(/^refs\/heads\//, ''),
    branches,
  };
}
