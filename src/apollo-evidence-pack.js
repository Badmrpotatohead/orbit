import { spawnSync } from './instrumented-child-process.js';

export const APOLLO_EVIDENCE_MAX_LINES = 160;
export const APOLLO_EVIDENCE_MAX_BYTES = 24 * 1024;

// Apollo handoffs are advise-only: Orbit gathers git/commit evidence and injects
// it; Apollo reasons over it and only corroborates with allowlisted read-only
// tools. Never depend on Apollo running non-allowlisted git or live Gemini calls.
export function boundApolloEvidence(text, label, limits = {}) {
  const maxLines = limits.maxLines || APOLLO_EVIDENCE_MAX_LINES;
  const maxBytes = limits.maxBytes || APOLLO_EVIDENCE_MAX_BYTES;
  const source = String(text || '').replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  let value = lines.slice(0, maxLines).join('\n');
  let truncated = lines.length > maxLines;
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    value = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
    truncated = true;
  }
  if (truncated) value += `\n[Orbit truncated ${label} at ${maxLines} lines / ${maxBytes} bytes.]`;
  return { value: value.trim(), truncated };
}

function runGitEvidence(projectPath, entry, runGit, limits) {
  try {
    const result = runGit('git', entry.args, {
      cwd: projectPath,
      encoding: 'utf8',
      windowsHide: true,
      timeout: entry.timeout || 10_000,
      maxBuffer: (limits.maxBytes || APOLLO_EVIDENCE_MAX_BYTES) * 2,
    });
    const bounded = boundApolloEvidence(`${result?.stdout || ''}${result?.stderr || ''}`, entry.label, limits);
    return { ...bounded, ok: result?.status === 0 };
  } catch (err) {
    return { value: `Unable to gather ${entry.label}: ${String(err?.message || err)}`, truncated: false, ok: false };
  }
}

export function gatherApolloGitEvidence(projectPath, entries, { runGit = spawnSync, limits = {} } = {}) {
  const normalizedLimits = {
    maxLines: limits.maxLines || APOLLO_EVIDENCE_MAX_LINES,
    maxBytes: limits.maxBytes || APOLLO_EVIDENCE_MAX_BYTES,
  };
  const evidence = {};
  const verification = {};
  let available = false;
  let truncated = false;
  for (const entry of entries || []) {
    if (!entry?.key || !Array.isArray(entry.args)) continue;
    const result = runGitEvidence(projectPath, entry, runGit, normalizedLimits);
    evidence[entry.key] = result.value || entry.emptyValue || '';
    verification[entry.key] = result.ok;
    available ||= result.ok;
    truncated ||= result.truncated;
  }
  return { available, truncated, verification, ...evidence };
}

export function gatherCommitEvidencePack(projectPath, commitHash, options = {}) {
  const commit = String(commitHash || '').trim();
  if (!commit) return { available: false, error: 'No quarantined commit hash was recorded.' };
  const evidence = gatherApolloGitEvidence(projectPath, [
    { key: 'commitSubject', label: 'commit subject', args: ['show', '-s', '--format=%s', '--no-ext-diff', commit] },
    { key: 'showStat', label: 'git show --stat', args: ['show', '--stat', '--format=medium', '--no-ext-diff', commit] },
    { key: 'nameStatus', label: 'commit name-status', args: ['diff-tree', '--no-commit-id', '--name-status', '-r', '--no-ext-diff', commit] },
    { key: 'diffCheck', label: 'git diff --check', args: ['diff', '--check', '--no-ext-diff', `${commit}^`, commit], emptyValue: 'No whitespace errors reported by git diff --check.' },
    { key: 'status', label: 'git status --porcelain', args: ['status', '--porcelain'], emptyValue: 'Working tree clean.' },
  ], options);
  const commitPaths = [...new Set(String(evidence.nameStatus || '').split(/\r?\n/)
    .flatMap(line => {
      const columns = line.split('\t');
      return /^[ACDMRTUXB]/.test(columns[0] || '') ? columns.slice(1).filter(Boolean) : [];
    }))];
  return { ...evidence, commit, commitHash: commit, commitPaths };
}

export function gatherStashEvidencePack(projectPath, stashRef = 'stash@{0}', options = {}) {
  return {
    ...gatherApolloGitEvidence(projectPath, [
      { key: 'stashDiff', label: `git stash show -p ${stashRef}`, args: ['stash', 'show', '-p', '--no-ext-diff', stashRef], timeout: 15_000, emptyValue: 'No textual changes reported by git stash show -p.' },
      { key: 'status', label: 'git status --porcelain', args: ['status', '--porcelain'], emptyValue: 'Working tree clean.' },
    ], options),
    stashRef,
  };
}

export function gatherConflictEvidencePack(projectPath, files = [], options = {}) {
  const paths = [...new Set((files || []).map(String).filter(Boolean))];
  return {
    ...gatherApolloGitEvidence(projectPath, [
      { key: 'diffCheck', label: 'git diff --check', args: ['diff', '--check', '--no-ext-diff'], emptyValue: 'No whitespace errors reported by git diff --check.' },
      { key: 'unmerged', label: 'git ls-files -u', args: ['ls-files', '-u', '--', ...paths], emptyValue: 'No unmerged index entries reported.' },
      { key: 'fileDiff', label: 'unmerged file diff', args: ['diff', '--no-ext-diff', '--', ...paths], timeout: 15_000, emptyValue: 'No working-tree diff was available for the listed files.' },
    ], options),
    files: paths,
  };
}
