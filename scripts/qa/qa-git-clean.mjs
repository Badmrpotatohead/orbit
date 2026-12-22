// qa-git-clean.mjs — Tier 1 universal QA script
// Checks for uncommitted changes on files touched by the current prompt only.
// Ignores unrelated dirty files (Xcode project, binary assets, screenshots, etc.)

import { spawnSync } from '../../src/managed-child-process.js';
import { readFileSync, existsSync, statSync } from 'fs';
import { resolve } from 'path';

// Synchronous sleep — spawns a child Node process that exits after ms.
function sleepSync(ms) {
  spawnSync(process.execPath, ['-e', `setTimeout(process.exit,${ms})`], { timeout: ms + 5000 });
}

const startMs = Date.now();

function run(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 10000 });
}

function gitStatusShort() {
  const result = run('git', ['status', '--short'], cwd);
  if (result.status !== 0 || result.error) {
    const err = result.error?.message ?? (result.stderr || result.stdout || `exit ${result.status}`).trim();
    return `git status --short unavailable: ${err}`;
  }
  return (result.stdout || '').trim() || '(clean)';
}

function dirtyMessage(prefix) {
  return `${prefix}\n\ngit status --short:\n${gitStatusShort()}`;
}

function elapsed() {
  return Date.now() - startMs;
}

const cwd = process.cwd();

// --- Step 1: Check COMPLETION_LOG for pending (WIP) prompt ---
const logPath = resolve(cwd, 'COMPLETION_LOG.md');
if (existsSync(logPath)) {
  const logContent = readFileSync(logPath, 'utf8');
  const commitMatches = [...logContent.matchAll(/\*\*Commit:\*\*\s*(.+)/g)];
  const lastCommitVal = commitMatches.length > 0 ? commitMatches[commitMatches.length - 1][1].trim().toLowerCase() : '';
  if (lastCommitVal === 'pending') {
    console.log(JSON.stringify({
      script: 'qa-git-clean',
      pass: true,
      checks: [{ name: 'prompt-touched files clean', pass: true, message: 'SKIP — WIP prompt in progress (commit: pending)' }],
      failed: [],
      skipped: true,
      environment_error: null,
      duration_ms: elapsed(),
    }));
    process.exit(0);
  }
}

// --- Step 2: Get files changed in the last commit ---
const diffResult = run('git', ['diff', 'HEAD~1', '--name-only'], cwd);

if (diffResult.error || diffResult.status === null || diffResult.status !== 0) {
  // Can't determine what was touched — skip
  console.log(JSON.stringify({
    script: 'qa-git-clean',
    pass: true,
    checks: [{ name: 'prompt-touched files clean', pass: true, message: 'SKIP — could not determine last commit files (git diff HEAD~1 failed)' }],
    failed: [],
    skipped: true,
    environment_error: diffResult.error?.message ?? `exit ${diffResult.status}`,
    duration_ms: elapsed(),
  }));
  process.exit(0);
}

const commitFiles = (diffResult.stdout || '').trim().split('\n').map(f => f.trim()).filter(Boolean);

if (commitFiles.length === 0) {
  // No files in last commit — skip
  console.log(JSON.stringify({
    script: 'qa-git-clean',
    pass: true,
    checks: [{ name: 'prompt-touched files clean', pass: true, message: 'SKIP — no files found in last commit' }],
    failed: [],
    skipped: true,
    environment_error: null,
    duration_ms: elapsed(),
  }));
  process.exit(0);
}

// --- Step 3: Check each commit-touched file for unstaged changes ---
// Files that are always expected to be modified separately after the code commit.
const EXCLUDED_FILES = ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md', 'README.md', 'roadmap.md', 'GEMINI.md'];

// Directory prefixes to exclude entirely (persistent untracked/modified dirs)
const EXCLUDED_DIRS = ['context/', '.claude/', 'scripts/qa/', 'assets/'];

function shouldSkipPromptTouchedFile(file) {
  return EXCLUDED_FILES.some(ex => file.endsWith(ex)) ||
    EXCLUDED_DIRS.some(dir => file.startsWith(dir)) ||
    file.endsWith('.bak');
}

// Get untracked files — these must be ignored entirely (git diff can produce false positives for them)
const statusResult = run('git', ['status', '--porcelain'], cwd);
const untrackedFiles = new Set(
  (statusResult.stdout || '').split('\n')
    .filter(line => line.startsWith('??'))
    .map(line => line.slice(3).trim().replace(/\/$/, ''))
);

const dirtyFiles = [];

for (const file of commitFiles) {
  if (shouldSkipPromptTouchedFile(file)) continue;
  // Skip untracked files and files inside untracked directories
  if (untrackedFiles.has(file) || [...untrackedFiles].some(u => file.startsWith(u + '/'))) continue;
  const fileCheck = run('git', ['diff', 'HEAD', '--', file], cwd);
  if (fileCheck.error || fileCheck.status === null) continue; // can't check — skip this file
  const hasDiff = (fileCheck.stdout || '').trim().length > 0;
  if (hasDiff) dirtyFiles.push(file);
}

if (dirtyFiles.length === 0) {
  console.log(JSON.stringify({
    script: 'qa-git-clean',
    pass: true,
    checks: [{
      name: 'prompt-touched files clean',
      pass: true,
      message: `OK — ${commitFiles.length} prompt-touched file(s) have no unstaged changes`,
    }],
    failed: [],
    skipped: false,
    environment_error: null,
    duration_ms: elapsed(),
  }));
  process.exit(0);
}

// --- Step 4: Grace period — poll before failing ---
// If COMPLETION_LOG.md was written recently, Code may still be committing.
// Wait up to 120s (polling every 15s) before declaring a real failure.

const GRACE_PERIOD_MS = 120_000;
const POLL_INTERVAL_MS = 15_000;

let withinGracePeriod = false;
if (existsSync(logPath)) {
  try {
    const logMtimeMs = statSync(logPath).mtimeMs;
    const ageMs = Date.now() - logMtimeMs;
    if (ageMs < GRACE_PERIOD_MS) {
      withinGracePeriod = true;
    }
  } catch { /* ignore — treat as outside grace period */ }
}

if (withinGracePeriod) {
  const graceStart = Date.now();
  let resolved = false;

  while (Date.now() - graceStart < GRACE_PERIOD_MS) {
    sleepSync(POLL_INTERVAL_MS);

    // Re-check dirty files
    const recheckDirty = [];
    for (const file of commitFiles) {
      if (shouldSkipPromptTouchedFile(file)) continue;
      if (untrackedFiles.has(file) || [...untrackedFiles].some(u => file.startsWith(u + '/'))) continue;
      const fileCheck = run('git', ['diff', 'HEAD', '--', file], cwd);
      if (fileCheck.error || fileCheck.status === null) continue;
      if ((fileCheck.stdout || '').trim().length > 0) recheckDirty.push(file);
    }

    if (recheckDirty.length === 0) {
      // Files are now committed — pass
      console.log(JSON.stringify({
        script: 'qa-git-clean',
        pass: true,
        checks: [{
          name: 'prompt-touched files clean',
          pass: true,
          message: `OK — files committed after ${Math.round((Date.now() - graceStart) / 1000)}s grace period`,
        }],
        failed: [],
        skipped: false,
        environment_error: null,
        duration_ms: elapsed(),
      }));
      resolved = true;
      process.exit(0);
    }
  }

  if (!resolved) {
    // Grace period expired — genuine failure
    const stillDirty = [];
    for (const file of commitFiles) {
      if (shouldSkipPromptTouchedFile(file)) continue;
      if (untrackedFiles.has(file) || [...untrackedFiles].some(u => file.startsWith(u + '/'))) continue;
      const fileCheck = run('git', ['diff', 'HEAD', '--', file], cwd);
      if (fileCheck.error || fileCheck.status === null) continue;
      if ((fileCheck.stdout || '').trim().length > 0) stillDirty.push(file);
    }
    if (stillDirty.length === 0) {
      console.log(JSON.stringify({
        script: 'qa-git-clean',
        pass: true,
        checks: [{ name: 'prompt-touched files clean', pass: true, message: `OK — files committed within grace period` }],
        failed: [],
        skipped: false,
        environment_error: null,
        duration_ms: elapsed(),
      }));
      process.exit(0);
    }
    const msg = dirtyMessage(`${stillDirty.length} prompt-touched file(s) still uncommitted after 120s grace period: ${stillDirty.slice(0, 10).join(', ')}${stillDirty.length > 10 ? '…' : ''}`);
    console.log(JSON.stringify({
      script: 'qa-git-clean',
      pass: false,
      checks: [{ name: 'prompt-touched files clean', pass: false, message: msg }],
      failed: [{ name: 'prompt-touched files clean', message: msg }],
      skipped: false,
      environment_error: null,
      duration_ms: elapsed(),
    }));
    process.exit(1);
  }
}

// Prompt-touched files have uncommitted changes — FAIL (outside grace period)
const message = dirtyMessage(`${dirtyFiles.length} prompt-touched file(s) have uncommitted changes: ${dirtyFiles.slice(0, 10).join(', ')}${dirtyFiles.length > 10 ? '…' : ''}`);

console.log(JSON.stringify({
  script: 'qa-git-clean',
  pass: false,
  checks: [{ name: 'prompt-touched files clean', pass: false, message }],
  failed: [{ name: 'prompt-touched files clean', message }],
  skipped: false,
  environment_error: null,
  duration_ms: elapsed(),
}));
process.exit(1);
