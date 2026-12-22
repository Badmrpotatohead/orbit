import { execFile } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { isChoreCompletionLogCommit } from './completion-report-ingestion.js';

const normalizePromptNumber = value => String(value ?? '').trim().replace(/^#/, '').toLowerCase();
const normalizePath = value => String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

function parseJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '')) ?? fallback; } catch { return fallback; }
}

function git(cwd, args, timeout = 10_000) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: process.platform === 'win32',
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function gitAsync(cwd, args, timeout = 10_000, execFileImpl = execFile) {
  return new Promise((resolve) => {
    execFileImpl('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      windowsHide: process.platform === 'win32',
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({
      ok: !error,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
    }));
  });
}

export function retryPromptNumber(row = {}) {
  return normalizePromptNumber(
    row.authoritative_prompt_number
      || row.authoritativePromptNumber
      || row.prompt_number
      || row.promptNumber,
  );
}

export function retryExpectedPaths(row = {}) {
  const outcomePaths = parseJson(row.outcome_paths ?? row.outcomePaths, []);
  if (Array.isArray(outcomePaths) && outcomePaths.length) {
    return [...new Set(outcomePaths.map(normalizePath).filter(Boolean))].sort();
  }
  const preflight = parseJson(row.preflight_json ?? row.preflight, {});
  const declared = Array.isArray(preflight?.directFiles) && preflight.directFiles.length
    ? preflight.directFiles
    : (Array.isArray(preflight?.editedFiles) ? preflight.editedFiles : []);
  if (declared.length) return [...new Set(declared.map(normalizePath).filter(Boolean))].sort();
  const content = String(row.content || '').replace(/\\/g, '/').toLowerCase();
  const mentionedLikelyFiles = (Array.isArray(preflight?.likelyFiles) ? preflight.likelyFiles : [])
    .map(normalizePath)
    .filter(path => path && content.includes(path.toLowerCase()));
  return [...new Set(mentionedLikelyFiles)].sort();
}

/**
 * Does this commit message say, in its own words, that the work is NOT finished?
 *
 * A commit tagged `#NNNN` proves someone attributed a commit to that prompt. It
 * does NOT prove the prompt's requirements were met — and this detector's output
 * is used to mark a retry SHIPPED without ever launching the agent, so an
 * over-confident match fabricates a completion.
 *
 * That is not hypothetical: on 2026-07-21 a hand-authored salvage commit titled
 * "[Orbit] Prompt #5655 — self-build durable artifact staging: schema columns"
 * carried only 16 lines of table definition. Its body said "PARTIAL: only the
 * schema landed" and named the follow-up explicitly. The retry was short-circuited
 * as COMPLETED anyway — an eight-part high-complexity prompt closed green, with
 * `staging_attempt_id` left with zero consumers anywhere in the codebase.
 *
 * The bias here is deliberate and one-directional: a false positive costs a
 * re-run of a prompt whose work may already exist (cheap, and the agent will
 * find the existing work), while a false negative closes unfinished work as
 * shipped (expensive, silent, and only discovered much later).
 */
export function commitDeclaresIncompleteWork(text) {
  const value = String(text || '');
  if (!value) return false;
  return [
    /\bpartial(?:ly)?\b/i,
    /\bwip\b/i,
    /\bsalvag(?:e|ed|ing)\b/i,
    /\bincomplete\b/i,
    /\bschema only\b/i,
    /\bstill needs\b/i,
    /\bnot (?:yet )?implemented\b/i,
    /\bdoes not implement\b/i,
    /\bfollow-?up\b[^.\n]{0,40}\b(?:needed|required|run|prompt)\b/i,
  ].some(pattern => pattern.test(value));
}

export function findRetryCommit({ projectRoot, row, runGit = git } = {}) {
  const promptNumber = retryPromptNumber(row);
  if (!projectRoot || !promptNumber) return null;
  const initialHead = String(row?.initial_head || row?.initialHead || '').trim();
  const range = initialHead && /^[0-9a-f]{7,64}$/i.test(initialHead) ? `${initialHead}..HEAD` : 'HEAD';
  // The BODY is required, not just the subject: a commit that admits it is
  // partial almost always says so in the body, and the old subject-only format
  // could not see it. %x1e separates records so multi-line bodies stay intact.
  const result = runGit(projectRoot, ['log', range, '--format=%H%x1f%s%x1f%b%x1e', '-n', '400']);
  if (!result?.ok) return null;
  const marker = new RegExp(`(?:^|\\s)#${promptNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
  for (const record of String(result.stdout || '').split('\x1e')) {
    const entry = record.replace(/^[\r\n]+/, '');
    if (!entry.trim()) continue;
    const [hash, subject = '', body = ''] = entry.split('\x1f');
    if (!/^[0-9a-f]{7,64}$/i.test(hash) || !marker.test(subject)) continue;
    // #5443 canary: an orbit-auto "chore: completion log for prompt #N" commit
    // matches the prompt-number marker but proves only a log write, never
    // implementation. Accepting it as recovery evidence fabricated a Shipped
    // verdict for phantom twin q9519 (cited chore 7c87f101). Keep scanning for a
    // real implementation commit instead.
    if (isChoreCompletionLogCommit(subject)) continue;
    // Same principle, different tell: a commit that declares itself unfinished is
    // not proof of completion either. Keep scanning; if nothing better exists the
    // caller falls through to 'execute' and the agent actually runs.
    if (commitDeclaresIncompleteWork(`${subject}\n${body}`)) continue;
    return { kind: 'commit', hash, subject, promptNumber };
  }
  return null;
}

export async function findRetryCommitAsync({ projectRoot, row, runGit = gitAsync } = {}) {
  const promptNumber = retryPromptNumber(row);
  if (!projectRoot || !promptNumber) return null;
  const initialHead = String(row?.initial_head || row?.initialHead || '').trim();
  const range = initialHead && /^[0-9a-f]{7,64}$/i.test(initialHead) ? `${initialHead}..HEAD` : 'HEAD';
  const result = await runGit(projectRoot, ['log', range, '--format=%H%x1f%s%x1f%b%x1e', '-n', '400']);
  if (!result?.ok) return null;
  const marker = new RegExp(`(?:^|\\s)#${promptNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
  for (const record of String(result.stdout || '').split('\x1e')) {
    const entry = record.replace(/^[\r\n]+/, '');
    if (!entry.trim()) continue;
    const [hash, subject = '', body = ''] = entry.split('\x1f');
    if (!/^[0-9a-f]{7,64}$/i.test(hash) || !marker.test(subject)) continue;
    if (isChoreCompletionLogCommit(subject) || commitDeclaresIncompleteWork(`${subject}\n${body}`)) continue;
    return { kind: 'commit', hash, subject, promptNumber };
  }
  return null;
}

function stashPaths(projectRoot, sha, runGit) {
  const result = runGit(projectRoot, ['diff', '--name-only', `${sha}^1`, sha]);
  if (!result?.ok) return [];
  return [...new Set(String(result.stdout || '').split(/\r?\n/).map(normalizePath).filter(Boolean))].sort();
}

async function stashPathsAsync(projectRoot, sha, runGit) {
  const result = await runGit(projectRoot, ['diff', '--name-only', `${sha}^1`, sha]);
  if (!result?.ok) return [];
  return [...new Set(String(result.stdout || '').split(/\r?\n/).map(normalizePath).filter(Boolean))].sort();
}

export function findRetryRecoveryStash({ projectRoot, row, runGit = git } = {}) {
  const promptNumber = retryPromptNumber(row);
  if (!projectRoot || !promptNumber) return null;
  const expectedPaths = retryExpectedPaths(row);
  const queueIds = new Set([
    row?.id,
    row?.root_queue_row_id,
    row?.rootQueueRowId,
    row?.parent_queue_row_id,
    row?.parentQueueRowId,
    row?.fallback_from,
    row?.fallbackFrom,
  ].map(Number).filter(value => Number.isSafeInteger(value) && value > 0));
  const result = runGit(projectRoot, ['stash', 'list', '--format=%H%x1f%gd%x1f%gs']);
  if (!result?.ok) return null;

  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const [sha, ref, ...messageParts] = line.split('\x1f');
    const message = messageParts.join('\x1f');
    if (!/^[0-9a-f]{7,64}$/i.test(sha) || !/^stash@\{\d+\}$/.test(ref)) continue;
    const promptTagged = new RegExp(`(?:^|[\\s\\[])prompt(?:=|\\s+#?)${promptNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(message);
    const queueTagged = [...queueIds].some(id => new RegExp(`(?:^|[\\s\\[])queue=${id}(?!\\d)`, 'i').test(message));
    const genericRecovery = /(?:^|\s)recovery:\s*preserve\b/i.test(message);
    if (!promptTagged && !queueTagged && !genericRecovery) continue;

    const files = stashPaths(projectRoot, sha, runGit);
    const fileSet = new Set(files);
    const declaredFilesMatch = expectedPaths.length > 0 && expectedPaths.every(path => fileSet.has(path));
    if (!promptTagged && !queueTagged && !declaredFilesMatch) continue;
    return {
      kind: 'stash',
      sha,
      ref,
      message,
      files,
      expectedPaths,
      promptNumber,
      matchedBy: promptTagged ? 'prompt-tag' : (queueTagged ? 'queue-tag' : 'declared-files'),
    };
  }
  return null;
}

export async function findRetryRecoveryStashAsync({ projectRoot, row, runGit = gitAsync } = {}) {
  const promptNumber = retryPromptNumber(row);
  if (!projectRoot || !promptNumber) return null;
  const expectedPaths = retryExpectedPaths(row);
  const queueIds = new Set([
    row?.id, row?.root_queue_row_id, row?.rootQueueRowId, row?.parent_queue_row_id,
    row?.parentQueueRowId, row?.fallback_from, row?.fallbackFrom,
  ].map(Number).filter(value => Number.isSafeInteger(value) && value > 0));
  const result = await runGit(projectRoot, ['stash', 'list', '--format=%H%x1f%gd%x1f%gs']);
  if (!result?.ok) return null;
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const [sha, ref, ...messageParts] = line.split('\x1f');
    const message = messageParts.join('\x1f');
    if (!/^[0-9a-f]{7,64}$/i.test(sha) || !/^stash@\{\d+\}$/.test(ref)) continue;
    const promptTagged = new RegExp(`(?:^|[\\s\\[])prompt(?:=|\\s+#?)${promptNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(message);
    const queueTagged = [...queueIds].some(id => new RegExp(`(?:^|[\\s\\[])queue=${id}(?!\\d)`, 'i').test(message));
    const genericRecovery = /(?:^|\s)recovery:\s*preserve\b/i.test(message);
    if (!promptTagged && !queueTagged && !genericRecovery) continue;
    const files = await stashPathsAsync(projectRoot, sha, runGit);
    const fileSet = new Set(files);
    const declaredFilesMatch = expectedPaths.length > 0 && expectedPaths.every(path => fileSet.has(path));
    if (!promptTagged && !queueTagged && !declaredFilesMatch) continue;
    return {
      kind: 'stash', sha, ref, message, files, expectedPaths, promptNumber,
      matchedBy: promptTagged ? 'prompt-tag' : (queueTagged ? 'queue-tag' : 'declared-files'),
    };
  }
  return null;
}

/**
 * #5443 canary q9591 — git-finalize HEAD myopia fix. Given an ordered (newest-first)
 * list of commits from HEAD back to the run baseline, return the first commit that
 * carries this prompt's #NNNN tag AND is NOT an orbit-auto chore completion-log
 * commit. This attributes the run's implementation commit even when projection/chore
 * commits sit ABOVE it on HEAD (the q9591 failure: chore 50d5707c above impl
 * 6c6b841f #5447). Bounded by `cap` commits. Pure — no git calls.
 */
export function firstImplementationCommitForPrompt(commits, promptNumber, { cap = 50 } = {}) {
  const pn = normalizePromptNumber(promptNumber);
  if (!pn || !Array.isArray(commits)) return null;
  const marker = new RegExp(`(?:^|\\s)#0*${pn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
  let scanned = 0;
  for (const c of commits) {
    if (scanned++ >= cap) break;
    const hash = String(c?.hash ?? c?.sha ?? '').trim();
    const subject = String(c?.subject ?? c?.message ?? '');
    if (!/^[0-9a-f]{7,64}$/i.test(hash)) continue;
    if (!marker.test(subject)) continue;
    if (isChoreCompletionLogCommit(subject)) continue;    // a chore proves a log write, not implementation
    return { kind: 'commit', hash, subject, promptNumber: pn };
  }
  return null;
}

export function inspectRetryRecoveryWork(options = {}) {
  const commit = findRetryCommit(options);
  if (commit) return { action: 'recover_commit', evidence: commit };
  const stash = findRetryRecoveryStash(options);
  if (stash) return { action: 'recover_stash', evidence: stash };
  return { action: 'execute', evidence: null };
}

// The queue launch path must never use the synchronous compatibility helper above:
// a cold `git log` or `git stash list` can hold Electron's event loop for seconds.
export async function inspectRetryRecoveryWorkAsync(options = {}) {
  const commit = await findRetryCommitAsync(options);
  if (commit) return { action: 'recover_commit', evidence: commit };
  const stash = await findRetryRecoveryStashAsync(options);
  if (stash) return { action: 'recover_stash', evidence: stash };
  return { action: 'execute', evidence: null };
}
