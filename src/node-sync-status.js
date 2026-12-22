import { execGitInWorker } from './git-executor.js';
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Packaged app.asar is a file (and Electron can present its contents as virtual
// directories). Neither is a valid native child cwd. Packaged builds have no
// checkout to compare, so skip their Git polling entirely.
export function isNodeSyncCheckout(cwd) {
  if (typeof cwd !== 'string' || !cwd || /\.asar(?:[\\/]|$)/i.test(cwd)) return false;
  try {
    if (!statSync(cwd).isDirectory()) return false;
    let directory = resolve(cwd);
    for (;;) {
      try {
        const marker = statSync(join(directory, '.git'));
        if (marker.isDirectory() || marker.isFile()) return true;
      } catch { /* Check ancestors for a checkout containing this directory. */ }
      const parent = dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  } catch { return false; }
}

export const NODE_SYNC_STATUS_SCHEMA_VERSION = 1;
export const NODE_SYNC_STATUS_INTERVAL_MS = 15_000;
export const NODE_SYNC_STATUS_STALE_AFTER_MS = 90_000;
export const NODE_SYNC_UPSTREAM_REF = '@{upstream}';

const SHA_RE = /^[0-9a-f]{7,64}$/i;

function text(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function sha(value) {
  const normalized = text(value);
  return normalized && SHA_RE.test(normalized) ? normalized.toLowerCase() : null;
}

function count(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function timestamp(value) {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function classifyNodeSyncStatus(snapshot, {
  now = Date.now(),
  staleAfterMs = NODE_SYNC_STATUS_STALE_AFTER_MS,
} = {}) {
  const reportedAt = timestamp(snapshot?.reportedAt ?? snapshot?.reported_at);
  const reportedMs = reportedAt ? Date.parse(reportedAt) : NaN;
  if (!reportedAt || !Number.isFinite(reportedMs) || now - reportedMs > staleAfterMs) return 'not_running';

  const currentHead = sha(snapshot?.currentHead ?? snapshot?.current_head ?? snapshot?.head);
  const processHead = sha(snapshot?.processHead ?? snapshot?.process_head);
  const behind = count(snapshot?.behind);
  const originHead = sha(snapshot?.originHead ?? snapshot?.origin_head);
  const comparisonKind = text(snapshot?.comparisonKind ?? snapshot?.comparison_kind);
  if (!currentHead || !processHead || behind === null || !originHead) return 'unknown';
  if (currentHead !== processHead) return 'pulled_not_restarted';
  if (behind > 0 && comparisonKind === 'canonical') return 'divergence';
  if (behind > 0) return 'behind';
  if (currentHead !== originHead) return 'different';
  return 'current';
}

export function normalizeNodeSyncStatus(snapshot, options = {}) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const currentHead = sha(source.currentHead ?? source.current_head ?? source.head);
  const originHead = sha(source.originHead ?? source.origin_head);
  const processHead = sha(source.processHead ?? source.process_head);
  const currentHeadCommittedAt = timestamp(source.currentHeadCommittedAt ?? source.current_head_committed_at);
  const behind = count(source.behind);
  const comparisonKind = text(source.comparisonKind ?? source.comparison_kind) === 'canonical'
    ? 'canonical'
    : 'upstream';
  const canonicalBranch = text(source.canonicalBranch ?? source.canonical_branch);
  const comparisonRef = text(source.comparisonRef ?? source.comparison_ref ?? source.originRef ?? source.origin_ref);
  const normalized = {
    schemaVersion: NODE_SYNC_STATUS_SCHEMA_VERSION,
    originRef: comparisonRef,
    comparisonRef,
    comparisonKind,
    canonicalBranch,
    currentHead,
    currentHeadShort: currentHead ? currentHead.slice(0, 12) : null,
    originHead,
    originHeadShort: originHead ? originHead.slice(0, 12) : null,
    processHead,
    processHeadShort: processHead ? processHead.slice(0, 12) : null,
    currentHeadCommittedAt,
    behind,
    reportedAt: timestamp(source.reportedAt ?? source.reported_at),
  };
  return { ...normalized, state: classifyNodeSyncStatus(normalized, options) };
}

async function readGitSnapshot({ cwd, runGit, canonicalBranch = null, previous = null }) {
  const read = async (args) => {
    try {
      if (!isNodeSyncCheckout(cwd)) return null;
      const result = await runGit(args, cwd);
      if ((result?.code != null && result.code !== 0)
        || (result?.status != null && result.status !== 0)) return null;
      return text(result?.stdout ?? result);
    } catch {
      return null;
    }
  };

  // These are local ref reads only. In particular, never add fetch/pull here.
  // A configured canonical branch is the publication authority; otherwise the
  // checkout's own upstream preserves the legacy comparison behavior.
  const normalizedCanonicalBranch = text(canonicalBranch);
  const comparisonKind = normalizedCanonicalBranch ? 'canonical' : 'upstream';
  const comparisonRef = normalizedCanonicalBranch
    ? `refs/heads/${normalizedCanonicalBranch}`
    : await read(['rev-parse', '--abbrev-ref', '--symbolic-full-name', NODE_SYNC_UPSTREAM_REF]);
  if (!comparisonRef) {
    return {
      currentHead: null,
      originHead: null,
      behind: null,
      currentHeadCommittedAt: null,
      comparisonRef: null,
      comparisonKind,
      canonicalBranch: normalizedCanonicalBranch,
    };
  }
  // Resolve both moving refs together, then use immutable object IDs for the
  // derived facts. Every poll still sees changes made outside Orbit.
  const refs = (await read(['rev-parse', '--revs-only', 'HEAD', comparisonRef]))?.split(/\r?\n/);
  const currentHead = refs?.length === 2 ? sha(refs[0]) : null;
  const originHead = refs?.length === 2 ? sha(refs[1]) : null;
  const unchanged = currentHead && originHead && previous?.currentHead === currentHead
    && previous?.originHead === originHead && previous?.comparisonRef === comparisonRef;
  const [behindText, currentHeadCommittedAt] = await Promise.all([
    !currentHead || !originHead ? null
      : unchanged && previous.behind !== null ? String(previous.behind)
        : read(['rev-list', '--count', `${currentHead}..${originHead}`]),
    !currentHead ? null
      : previous?.currentHead === currentHead && previous.currentHeadCommittedAt ? previous.currentHeadCommittedAt
        : read(['show', '-s', '--format=%cI', currentHead]),
  ]);
  return {
    currentHead: sha(currentHead),
    originHead: sha(originHead),
    behind: count(behindText),
    currentHeadCommittedAt: timestamp(currentHeadCommittedAt),
    comparisonRef,
    comparisonKind,
    canonicalBranch: normalizedCanonicalBranch,
  };
}

function defaultRunGit(args, cwd) {
  return execGitInWorker(cwd, args, {
    encoding: 'utf8',
    timeout: 8_000,
    windowsHide: true,
    label: 'node-sync-status',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

export function createNodeSyncStatusTracker({
  cwd = process.cwd(),
  runGit = defaultRunGit,
  now = () => Date.now(),
  intervalMs = NODE_SYNC_STATUS_INTERVAL_MS,
  staleAfterMs = NODE_SYNC_STATUS_STALE_AFTER_MS,
  canonicalBranch = null,
  log = () => {},
} = {}) {
  let processHead = null;
  let snapshot = normalizeNodeSyncStatus({}, { now: now(), staleAfterMs });
  let timer = null;
  let refreshPromise = null;
  let derivedFactsExpireAt = 0;

  async function refresh() {
    if (refreshPromise) return refreshPromise;
    if (!isNodeSyncCheckout(cwd)) return snapshot;
    // Bound reuse even for unchanged IDs: an external shallow-history deepen
    // or graft edit can change the available graph without moving either ref.
    const previous = now() < derivedFactsExpireAt ? snapshot : null;
    refreshPromise = readGitSnapshot({ cwd, runGit, canonicalBranch, previous })
      .then((git) => {
        if (!previous || git.currentHead !== previous.currentHead
          || git.originHead !== previous.originHead || git.behind !== previous.behind) {
          derivedFactsExpireAt = now() + 300_000;
        }
        if (!processHead && git.currentHead) processHead = git.currentHead;
        const next = normalizeNodeSyncStatus({
          ...git,
          processHead,
          reportedAt: new Date(now()).toISOString(),
        }, { now: now(), staleAfterMs });
        snapshot = next;
        return next;
      })
      .catch((error) => {
        log(`[node-sync] local snapshot unavailable: ${error?.message || error}`);
        return snapshot;
      })
      .finally(() => { refreshPromise = null; });
    return refreshPromise;
  }

  function start() {
    if (timer) return;
    void refresh();
    timer = setInterval(() => { void refresh(); }, Math.max(1_000, intervalMs));
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start,
    stop,
    refresh,
    getStatus: () => normalizeNodeSyncStatus(snapshot, { now: now(), staleAfterMs }),
    diagnostics: () => ({ refreshInFlight: Boolean(refreshPromise) }),
  };
}

let activeTracker = null;

export function startNodeSyncStatusTracking(options = {}) {
  activeTracker?.stop();
  activeTracker = createNodeSyncStatusTracker(options);
  activeTracker.start();
  return activeTracker;
}

export function stopNodeSyncStatusTracking() {
  activeTracker?.stop();
  activeTracker = null;
}

/** Cache-only read for request, poll, and relay metadata paths. */
export function getNodeSyncStatus() {
  return activeTracker ? activeTracker.getStatus() : normalizeNodeSyncStatus({});
}
