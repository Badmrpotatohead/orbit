// Admission policy for background per-project git status refreshes.
//
// Two failure modes drove this: a burst of refreshes across every registered
// project turned into a disk-I/O stampede, and one of those bursts landing on
// top of an agent spawn starved the spawn's own git work behind ~26 cold
// repository scans. The policy is deliberately pure so both rules are testable
// without a server, a repository, or a clock.

// Heavy-operation labels that mean "a runner is being launched right now".
// These are the prefixes registered by spawnClaudeCode and by startup queue
// recovery (see heavy-op-breadcrumb.js callers).
export const AGENT_LAUNCH_HEAVY_OP_PREFIXES = Object.freeze([
  'agent-spawn:',
  'queue-launch:',
  'startup:queue-recovery',
]);

// Minimum wall-clock gap between two background repository scans starting.
// Measured from scan start, not scan completion, so a fast scan cannot let the
// next one begin immediately behind it.
export const BACKGROUND_GIT_SCAN_MIN_GAP_MS = 500;

// How long to wait before re-testing admission while a launch is in flight.
export const BACKGROUND_GIT_SCAN_LAUNCH_RETRY_MS = 1500;

function normalizedLabels(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map(label => String(label || '').trim())
    .filter(Boolean);
}

export function isAgentLaunchInProgress(labels = []) {
  return normalizedLabels(labels).some(label => (
    AGENT_LAUNCH_HEAVY_OP_PREFIXES.some(prefix => label.startsWith(prefix))
  ));
}

/**
 * Projects that own an in-flight launch. `agent-spawn:<slug>:<source>[:rowId]`
 * is the only label shape that names a project; the others pause every project
 * because they cannot be attributed to one.
 */
export function activeLaunchSlugs(labels = []) {
  const slugs = new Set();
  for (const label of normalizedLabels(labels)) {
    if (!label.startsWith('agent-spawn:')) continue;
    const slug = label.slice('agent-spawn:'.length).split(':')[0];
    if (slug) slugs.add(slug);
  }
  return slugs;
}

/**
 * Decide whether one candidate project may start its background scan now.
 *
 * Returns { action: 'run' | 'defer', delayMs, reason }. A launching project is
 * still allowed to refresh its own status — the rule pauses scans *across other
 * projects*, which is what turns a spawn into a stampede.
 */
export function planNextBackgroundGitScan({
  slug,
  launchLabels = [],
  lastScanStartedAtMs = 0,
  nowMs = Date.now(),
  minGapMs = BACKGROUND_GIT_SCAN_MIN_GAP_MS,
  launchRetryMs = BACKGROUND_GIT_SCAN_LAUNCH_RETRY_MS,
} = {}) {
  const launching = activeLaunchSlugs(launchLabels);
  const anyLaunch = isAgentLaunchInProgress(launchLabels);
  if (anyLaunch && !launching.has(String(slug || ''))) {
    return {
      action: 'defer',
      delayMs: Math.max(0, Number(launchRetryMs) || 0),
      reason: 'agent-launch-in-progress',
    };
  }

  const gap = Math.max(0, Number(minGapMs) || 0);
  const since = Number(nowMs) - Number(lastScanStartedAtMs || 0);
  if (Number.isFinite(since) && since < gap) {
    return { action: 'defer', delayMs: Math.max(1, gap - since), reason: 'min-gap' };
  }

  return { action: 'run', delayMs: 0, reason: null };
}

/**
 * Pick the first queued project that may run now. Head-of-line blocking would
 * otherwise stall the launching project's own refresh behind a paused one.
 */
export function selectNextBackgroundGitScan(queue = [], options = {}) {
  const entries = Array.isArray(queue) ? queue : [];
  let firstDefer = null;
  for (let index = 0; index < entries.length; index += 1) {
    const plan = planNextBackgroundGitScan({ ...options, slug: entries[index]?.slug });
    if (plan.action === 'run') return { index, plan };
    if (!firstDefer || plan.delayMs < firstDefer.plan.delayMs) firstDefer = { index, plan };
  }
  return firstDefer || { index: -1, plan: { action: 'defer', delayMs: 0, reason: 'empty-queue' } };
}
