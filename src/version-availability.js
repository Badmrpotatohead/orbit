import { dirname, relative } from 'node:path';
import { applyRenumber, _isSuppressed } from './completion-projection.js';
import { execGitInWorker } from './git-executor.js';
import { maxOrbitRuntimeVersion } from './orbit-runtime-version.js';
import {
  parseCompletionEntriesAsync,
  parseCompletionEntriesContent,
} from './parser.js';
import { projectPromptNumberCorrectionState } from './prompt-number-correction-ledger.js';

const TASK_COMMIT_RE = /^(?:\[[^\]]+\]\s+Prompt\s+)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b/i;

function configuredCanonicalBranch(projectConfig = {}) {
  const value = String(
    projectConfig?.settings?.worktree?.canonicalBranch
      || projectConfig?.worktree?.canonicalBranch
      || '',
  ).trim();
  return value || null;
}

function numericVersion(number) {
  return Number.isSafeInteger(number) && number > 0 ? `2.${number}` : null;
}

async function highestPromptNumber(labels, projectConfig, promptExists) {
  const correction = projectPromptNumberCorrectionState(projectConfig);
  const suppressed = correction.suppressedRanges.length ? correction.suppressedRanges : null;
  const renumberMap = Object.keys(correction.renumberMap).length ? correction.renumberMap : null;
  const candidates = new Set();
  for (const label of labels || []) {
    const mapped = applyRenumber(String(label || '').trim().toLowerCase(), renumberMap);
    const number = Number.parseInt(mapped, 10);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    if (suppressed && _isSuppressed(number, suppressed)) continue;
    candidates.add(number);
  }
  for (const number of [...candidates].sort((a, b) => b - a)) {
    if (await promptExists(number)) return number;
  }
  return null;
}

function undetermined(reason, details = {}) {
  return {
    ...details,
    state: 'undetermined',
    trustworthy: false,
    available: details.available || null,
    reason,
  };
}

function unresolvedCanonicalEvidence(reason, details = {}) {
  if (Number(details.checkoutBehind) > 0) {
    return {
      ...details,
      state: 'divergence',
      trustworthy: false,
      reason: 'checkout_behind_canonical',
      warning: reason,
    };
  }
  return undetermined(reason, details);
}

async function defaultRunGit(cwd, args) {
  return execGitInWorker(cwd, args, {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    label: 'version-availability',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

export async function resolveVersionAvailability({
  logPath,
  fallbackVersion,
  projectConfig = {},
  runGit = defaultRunGit,
  parseFileEntries = parseCompletionEntriesAsync,
  promptExists = async () => true,
} = {}) {
  const running = String(fallbackVersion || '').trim();
  const canonicalBranch = configuredCanonicalBranch(projectConfig);

  // Projects that have not opted into the canonical/workspace contract keep
  // their existing working-tree completion-log resolution behavior.
  if (!canonicalBranch) {
    try {
      const entries = await parseFileEntries(logPath, 20);
      const promptNumber = await highestPromptNumber(
        (entries || []).map(entry => entry?.number),
        projectConfig,
        promptExists,
      );
      const logVersion = numericVersion(promptNumber);
      const available = maxOrbitRuntimeVersion(running, logVersion);
      return {
        state: available && available !== running ? 'behind' : 'current',
        trustworthy: true,
        available: available || running,
        reason: 'working_tree_legacy',
        source: 'working_tree_completion_log',
        canonicalBranch: null,
        logVersion,
        corroboratedVersion: null,
        checkoutBehind: null,
      };
    } catch (error) {
      return undetermined('working_tree_log_unreadable', {
        error: error?.message || String(error),
        canonicalBranch: null,
      });
    }
  }

  const repositoryRoot = String(projectConfig?.path || dirname(logPath));
  const relativeLogPath = relative(repositoryRoot, logPath).replaceAll('\\', '/');
  if (!relativeLogPath || relativeLogPath === '..' || relativeLogPath.startsWith('../')) {
    return undetermined('completion_log_outside_project', { canonicalBranch });
  }

  const canonicalRef = `refs/heads/${canonicalBranch}`;
  try {
    const [canonicalHeadResult, checkoutHeadResult, behindResult, logResult, commitsResult] = await Promise.all([
      runGit(repositoryRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]),
      runGit(repositoryRoot, ['rev-parse', '--verify', 'HEAD']),
      runGit(repositoryRoot, ['rev-list', '--count', `HEAD..${canonicalRef}`]),
      runGit(repositoryRoot, ['show', `${canonicalRef}:${relativeLogPath}`]),
      runGit(repositoryRoot, [
        'log',
        '--format=%s',
        '--extended-regexp',
        '--grep=^#[0-9]',
        '--grep=^\\[[^]]+\\][[:space:]]+Prompt[[:space:]]+#[0-9]',
        canonicalRef,
      ]),
    ]);

    const canonicalHead = String(canonicalHeadResult?.stdout || '').trim().toLowerCase();
    const checkoutHead = String(checkoutHeadResult?.stdout || '').trim().toLowerCase();
    const checkoutBehind = Number.parseInt(String(behindResult?.stdout || '').trim(), 10);
    if (!canonicalHead || !checkoutHead || !Number.isInteger(checkoutBehind) || checkoutBehind < 0) {
      return undetermined('canonical_comparison_unreadable', { canonicalBranch, canonicalRef });
    }

    const logEntries = parseCompletionEntriesContent(String(logResult?.stdout || ''), 0, undefined, {
      skipNotesSanitize: true,
    });
    const logNumber = await highestPromptNumber(
      logEntries.map(entry => entry?.number),
      projectConfig,
      promptExists,
    );
    const commitLabels = String(commitsResult?.stdout || '')
      .split(/\r?\n/)
      .map(subject => subject.match(TASK_COMMIT_RE)?.[1] || null)
      .filter(Boolean);
    const corroboratedNumber = await highestPromptNumber(commitLabels, projectConfig, promptExists);
    const logVersion = numericVersion(logNumber);
    const corroboratedVersion = numericVersion(corroboratedNumber);
    const candidate = maxOrbitRuntimeVersion(logVersion, corroboratedVersion) || null;

    if (!logVersion || !corroboratedVersion) {
      return unresolvedCanonicalEvidence('canonical_evidence_missing', {
        available: candidate,
        canonicalBranch,
        canonicalRef,
        canonicalHead,
        checkoutHead,
        checkoutBehind,
        logVersion,
        corroboratedVersion,
        source: 'canonical_log_and_landed_commits',
      });
    }
    if (logVersion !== corroboratedVersion) {
      return unresolvedCanonicalEvidence('canonical_evidence_mismatch', {
        available: candidate,
        canonicalBranch,
        canonicalRef,
        canonicalHead,
        checkoutHead,
        checkoutBehind,
        logVersion,
        corroboratedVersion,
        source: 'canonical_log_and_landed_commits',
      });
    }

    const common = {
      trustworthy: true,
      available: corroboratedVersion,
      canonicalBranch,
      canonicalRef,
      canonicalHead,
      checkoutHead,
      checkoutBehind,
      logVersion,
      corroboratedVersion,
      source: 'canonical_log_and_landed_commits',
    };
    if (checkoutBehind > 0) {
      return { ...common, state: 'divergence', reason: 'checkout_behind_canonical' };
    }
    if (checkoutHead !== canonicalHead) {
      return undetermined('checkout_differs_from_canonical', common);
    }
    if (running === corroboratedVersion) {
      return { ...common, state: 'current', reason: 'canonical_verified' };
    }
    if (maxOrbitRuntimeVersion(running, corroboratedVersion) === corroboratedVersion) {
      return { ...common, state: 'behind', reason: 'restart_may_be_needed' };
    }
    return undetermined('running_newer_than_canonical', common);
  } catch (error) {
    return undetermined('canonical_unreadable', {
      error: error?.message || String(error),
      canonicalBranch,
      canonicalRef,
      source: 'canonical_log_and_landed_commits',
    });
  }
}
