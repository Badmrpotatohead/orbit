import { notifySalvageRefChanged } from './salvage-ref-events.js';

const ZERO_OID = '0000000000000000000000000000000000000000';

function statusOf(result) {
  return Number.isFinite(result?.status) ? result.status : (Number.isFinite(result?.code) ? result.code : -1);
}

function outputOf(result) {
  return String(result?.stdout || '').trim();
}

function safeContext(value) {
  return String(value || 'stash-restore')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'stash-restore';
}

function timestampForRef(now) {
  return now().toISOString().replace(/[:.]/g, '-');
}

async function resolveCommit(runGit, ref) {
  const result = await runGit(['rev-parse', '--verify', `${ref}^{commit}`], 10_000);
  if (statusOf(result) !== 0) throw new Error(String(result?.stderr || result?.stdout || `could not resolve ${ref}`).trim());
  return outputOf(result).toLowerCase();
}

async function countRange(runGit, range) {
  const result = await runGit(['rev-list', '--count', range], 10_000);
  const raw = outputOf(result);
  if (statusOf(result) !== 0 || !/^\d+$/.test(raw)) throw new Error(`could not compare ${range}`);
  return Number(raw);
}

async function createSalvageRef(runGit, prefix, stashSha) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const refName = attempt === 0 ? prefix : `${prefix}-${attempt + 1}`;
    const created = await runGit(['update-ref', refName, stashSha, ZERO_OID], 10_000);
    if (statusOf(created) === 0) return refName;
    const existing = await runGit(['rev-parse', '--verify', '--quiet', refName], 5_000);
    if (statusOf(existing) !== 0) {
      throw new Error(String(created?.stderr || created?.stdout || `could not create ${refName}`).trim());
    }
  }
  throw new Error(`could not allocate a unique salvage ref under ${prefix}`);
}

/**
 * Stashes are commits whose first parent is the HEAD they were captured from.
 * A restore is safe only while that parent is still the current HEAD. Any other
 * HEAD means the overlay belongs to a superseded canonical snapshot, so park the
 * stash commit under a durable ref and remove it from the reapply queue.
 */
export async function guardCanonicalStashRestore({
  runGit,
  stashRef = 'stash@{0}',
  stashSha = null,
  context = 'stash-restore',
  projectRoot = null,
  now = () => new Date(),
  notify = null,
} = {}) {
  try {
    const sha = stashSha || await resolveCommit(runGit, stashRef);
    const [baseCommit, headCommit] = await Promise.all([
      resolveCommit(runGit, `${sha}^1`),
      resolveCommit(runGit, 'HEAD'),
    ]);
    if (baseCommit === headCommit) {
      return { ok: true, apply: true, stale: false, stashSha: sha, baseCommit, headCommit, ahead: 0, behind: 0 };
    }

    const [ahead, behind] = await Promise.all([
      countRange(runGit, `${baseCommit}..${headCommit}`),
      countRange(runGit, `${headCommit}..${baseCommit}`),
    ]);
    const refName = await createSalvageRef(
      runGit,
      `refs/salvage/${safeContext(context)}-${timestampForRef(now)}`,
      sha,
    );
    if (projectRoot) notifySalvageRefChanged(projectRoot);

    // The durable ref is created first. A failed drop only leaves an extra copy;
    // it can never make the parked overlay disappear.
    const drop = await runGit(['stash', 'drop', stashRef], 10_000);
    const stashDropped = statusOf(drop) === 0;
    const result = {
      ok: true,
      apply: false,
      stale: true,
      parked: true,
      refName,
      stashRef,
      stashSha: sha,
      baseCommit,
      headCommit,
      ahead,
      behind,
      stashDropped,
    };
    try { await notify?.(result); } catch { /* notification failure never risks or reapplies the overlay */ }
    return result;
  } catch (error) {
    return { ok: false, apply: false, stale: null, parked: false, error: error?.message || String(error) };
  }
}

export function describeParkedOverlay(result) {
  const distance = result.behind
    ? `HEAD is ${result.ahead} commit(s) ahead and ${result.behind} commit(s) behind its base`
    : `HEAD is ${result.ahead} commit(s) past its base`;
  return `Orbit parked a stale saved overlay at ${result.refName}; ${distance}. It was not applied.`;
}
