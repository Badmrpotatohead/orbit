import { normalizeReportedCommit } from './pty-two-signal.js';

const OPEN_TAG = '<completion_report>';
const DEFAULT_FINAL_REGION_BYTES = 32 * 1024;

function reject(log, rule, reason, extra = {}) {
  log(`[pty-report] rejected scrollback completion_report rule=${rule} reason=${reason}`);
  return { ok: false, rule, reason, report: null, ...extra };
}

/**
 * Scrollback is an untrusted transcript: it contains both the agent's terminal
 * output and text the agent typed while editing files. There is no stable Codex
 * PTY turn delimiter after terminal rendering, so accept only the final bounded
 * region and require every hash-shaped claimed commit to resolve in this repo.
 */
export async function acceptPtyScrollbackCompletionReport({
  scrollback,
  report,
  isCommitResolvable = async () => false,
  finalRegionBytes = DEFAULT_FINAL_REGION_BYTES,
  log = () => {},
} = {}) {
  if (!report) return { ok: false, rule: 'no-report', reason: 'no parsed report', report: null };

  const raw = String(scrollback || '');
  const start = raw.toLowerCase().lastIndexOf(OPEN_TAG);
  if (start < 0) return reject(log, 'scrollback-block-missing', 'parsed report has no complete raw block');

  const regionBytes = Number.isFinite(Number(finalRegionBytes)) && Number(finalRegionBytes) > 0
    ? Number(finalRegionBytes)
    : DEFAULT_FINAL_REGION_BYTES;
  const finalRegionStart = Math.max(0, raw.length - regionBytes);
  if (start < finalRegionStart) {
    return reject(log, 'scrollback-final-region', `block offset=${start} is before final-region offset=${finalRegionStart}`);
  }

  const claimedCommit = normalizeReportedCommit(report.commit);
  if (claimedCommit.kind === 'invalid') {
    return reject(log, 'commit-unresolvable', 'claimed commit is not a resolvable object name');
  }
  if (claimedCommit.kind === 'hash') {
    let resolves = false;
    try { resolves = await isCommitResolvable(claimedCommit.value); } catch { resolves = false; }
    if (resolves !== true) {
      return reject(log, 'commit-unresolvable', `claimed commit ${claimedCommit.value} does not resolve to a commit object`);
    }
  }

  return { ok: true, rule: null, reason: 'accepted', report };
}
