import { extractPrePushHookFailures, redactGitDiagnostic } from './git-publish-state.js';
import { formatBoundedPathList } from './bounded-status-path-list.js';

const cachedProjectObservations = new Map();

// Prompt #7385 incident evidence: the affected checkout reached 39 commits
// behind while still reporting successful runs. One missing commit is therefore
// the earliest meaningful warning boundary; waiting for a larger gap recreates
// a silent-loss window with no operational benefit.
export const CHECKOUT_STALENESS_WARNING_COMMITS = 1;

function observationKey(slug) {
  return String(slug || '').trim().toLowerCase();
}

export function recordCanonicalCheckoutHealthObservation(observation, { observedAt = new Date().toISOString() } = {}) {
  const slug = observationKey(observation?.slug);
  if (!slug) return null;
  const recorded = Object.freeze({ ...observation, slug, observedAt, inspectionError: null });
  cachedProjectObservations.set(slug, recorded);
  return recorded;
}

export function recordCanonicalCheckoutHealthFailure(slug, error, { observedAt = new Date().toISOString() } = {}) {
  const key = observationKey(slug);
  if (!key) return null;
  const prior = cachedProjectObservations.get(key) || {};
  const recorded = Object.freeze({
    ...prior,
    slug: key,
    observedAt,
    inspectionError: String(error?.message || error || 'checkout inspection failed'),
  });
  cachedProjectObservations.set(key, recorded);
  return recorded;
}

export function getCanonicalCheckoutHealthObservation(slug) {
  return cachedProjectObservations.get(observationKey(slug)) || null;
}

export function resetCanonicalCheckoutHealthObservationsForTests() {
  cachedProjectObservations.clear();
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return null; }
}

function collectPushText(row) {
  const result = parseJson(row?.push_result);
  const terminal = parseJson(row?.terminal_reason);
  return [
    row?.push_error,
    row?.error,
    row?.stderr,
    result?.stderrSummary,
    result?.stderr,
    result?.error,
    result?.message,
    result?.reason,
    result?.failureDetail,
    Array.isArray(result?.hookFailures) ? result.hookFailures.join('\n') : null,
    terminal?.summary,
    terminal?.reason,
    terminal?.evidence?.publish?.stderrSummary,
    terminal?.evidence?.publish?.message,
  ].filter(Boolean).join('\n');
}

function gateLabel(check, text) {
  const combined = `${check || ''}\n${text || ''}`;
  if (/prompt[- ]number|allocation|ledger/i.test(combined)) return 'prompt-number ledger gate';
  if (/scope guard|scope[- ](?:check|gate)|out[- ]of[- ]scope/i.test(combined)) return 'scope guard';
  return String(check || '').trim() || 'pre-push hook';
}

function actionableDetail(text, fallback) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const exact = lines.find(line => /has no allocation|unclaimed prompt|scope guard|out[- ]of[- ]scope/i.test(line))
    || lines.find(line => /push blocked/i.test(line))
    || lines.find(line => /failing required checks?/i.test(line));
  return redactGitDiagnostic(exact || fallback || lines[0] || 'the gate did not provide a detail', { maxLength: 500 });
}

export function identifyRefusingPushGate(rows = []) {
  for (const row of rows) {
    const text = collectPushText(row);
    if (!text) continue;
    const result = parseJson(row?.push_result) || { stderr: text };
    const checks = extractPrePushHookFailures({
      ...result,
      stderr: [result?.stderr, result?.stderrSummary, text].filter(Boolean).join('\n'),
    });
    const check = checks[0] || '';
    const hasSpecificFailure = check
      || /prompt[- ]number|allocation|ledger|scope guard|out[- ]of[- ]scope|pre-push/i.test(text);
    if (!hasSpecificFailure) continue;
    const gate = gateLabel(check, text);
    const detail = actionableDetail(text, check);
    return Object.freeze({
      gate,
      detail,
      queueRowId: row?.id ?? null,
      promptNumber: row?.prompt_number ?? null,
      message: `Push blocked by the ${gate}: ${detail}`,
    });
  }
  return null;
}

export function buildCanonicalCheckoutHealth({
  slug,
  projectRoot,
  canonicalBranch,
  actualBranch,
  aheadCount = 0,
  behindCount = 0,
  dirtyPaths = [],
  trackedDirtyPaths = [],
  untrackedPaths = [],
  unpushedRows = [],
  dependencyStatus = null,
  indexLock = null,
} = {}) {
  const expected = String(canonicalBranch || 'master').replace(/^refs\/heads\//, '');
  const actual = String(actualBranch || 'detached HEAD');
  const count = Math.max(0, Number(aheadCount) || 0);
  const behind = Math.max(0, Number(behindCount) || 0);
  const dirty = [...new Set((Array.isArray(dirtyPaths) ? dirtyPaths : []).map(String).filter(Boolean))];
  const tracked = [...new Set((Array.isArray(trackedDirtyPaths) ? trackedDirtyPaths : []).map(String).filter(Boolean))];
  const untracked = [...new Set((Array.isArray(untrackedPaths) ? untrackedPaths : []).map(String).filter(Boolean))];
  const issues = [];

  if (actual !== expected) {
    issues.push(Object.freeze({
      kind: 'branch-drift',
      severity: 'critical',
      message: `Canonical checkout is on ${actual}; Orbit must run from ${expected}.`,
      cause: `HEAD points to ${actual} instead of refs/heads/${expected}`,
    }));
  }

  if (count > 0) {
    const blocker = identifyRefusingPushGate(unpushedRows);
    const countLabel = `${count} unpushed commit${count === 1 ? '' : 's'}`;
    issues.push(Object.freeze({
      kind: 'unpushed-commits',
      severity: count >= 5 ? 'critical' : 'warning',
      message: blocker ? `${countLabel}. ${blocker.message}` : `${countLabel}; no recorded refusing gate was found.`,
      cause: blocker?.detail || 'local commits are not reachable from the configured upstream',
      gate: blocker?.gate || null,
      count,
    }));
  }

  if (behind >= CHECKOUT_STALENESS_WARNING_COMMITS) {
    issues.push(Object.freeze({
      kind: 'behind-upstream',
      severity: 'warning',
      message: `Canonical branch is ${behind} commit${behind === 1 ? '' : 's'} behind its configured upstream.`,
      cause: 'the local publication tip does not contain the current upstream tip',
      count: behind,
    }));
  }

  if (indexLock?.exists) {
    const stale = indexLock.stale === true;
    issues.push(Object.freeze({
      kind: stale ? 'stale-git-index-lock' : 'git-index-lock',
      severity: stale ? 'critical' : 'warning',
      message: String(indexLock.message || `Git index lock ${indexLock.path || '.git/index.lock'} exists.`),
      cause: stale
        ? 'the lock file has no live owning process'
        : indexLock.ownership === 'live' ? 'a live process currently owns the Git index lock' : 'lock ownership could not be verified',
      lockPath: indexLock.path || null,
      lockAgeMs: Number(indexLock.ageMs) || 0,
      clearable: indexLock.clearable === true,
      holders: Object.freeze([...(indexLock.holders || [])]),
    }));
  }

  if (dirty.length > 0) {
    const bounded = formatBoundedPathList(dirty);
    issues.push(Object.freeze({
      kind: 'canonical-worktree-dirty',
      severity: tracked.length > 0 ? 'critical' : 'warning',
      message: `Canonical checkout is dirty (${dirty.length} path${dirty.length === 1 ? '' : 's'}: ${bounded.preview}).`,
      cause: tracked.length > 0
        ? 'tracked canonical files differ from HEAD'
        : 'untracked paths are present in the canonical checkout',
      paths: Object.freeze(dirty),
      trackedPaths: Object.freeze(tracked),
      untrackedPaths: Object.freeze(untracked),
    }));
  }

  if (dependencyStatus?.healthy === false) {
    const installing = dependencyStatus.state === 'installing' || dependencyStatus.installing === true;
    issues.push(Object.freeze({
      kind: installing ? 'dependency-install' : 'dependency-damage',
      severity: installing ? 'warning' : 'critical',
      message: dependencyStatus.message,
      cause: dependencyStatus.reason,
      missingPackages: Object.freeze([...(dependencyStatus.missingPackages || [])]),
    }));
  }

  return Object.freeze({
    slug: String(slug || ''),
    projectRoot: String(projectRoot || ''),
    canonicalBranch: expected,
    actualBranch: actual,
    aheadCount: count,
    behindCount: behind,
    healthy: issues.length === 0,
    severity: issues.some(issue => issue.severity === 'critical') ? 'critical' : issues.length ? 'warning' : 'ok',
    issues: Object.freeze(issues),
    summary: issues.map(issue => issue.message).join(' '),
    correctiveActionsAttempted: false,
  });
}

function incidentIssue(incident) {
  const conditionId = String(incident?.condition_id || incident?.conditionId || '').trim();
  if (!['default-branch-ahead', 'canonical-checkout-behind', 'canonical-worktree-dirty', 'stale-git-index-lock'].includes(conditionId)) return null;
  return Object.freeze({
    kind: conditionId,
    severity: 'critical',
    message: String(incident?.diagnosis || incident?.reason || `${conditionId} requires attention.`),
    cause: 'cached autonomy checkout observation',
  });
}

export function buildCanonicalCheckoutHealthAggregate({
  projects = {},
  incidents = [],
  getObservation = getCanonicalCheckoutHealthObservation,
} = {}) {
  const incidentsByProject = new Map();
  for (const incident of Array.isArray(incidents) ? incidents : []) {
    const slug = observationKey(incident?.project);
    const issue = incidentIssue(incident);
    if (!slug || !issue) continue;
    const existing = incidentsByProject.get(slug) || [];
    existing.push(issue);
    incidentsByProject.set(slug, existing);
  }

  const projectHealth = [];
  const inspectionErrors = [];
  for (const [rawSlug, project] of Object.entries(projects || {})) {
    if (!project?.path) continue;
    const slug = observationKey(rawSlug);
    let observation = null;
    let observationReadError = null;
    try {
      observation = getObservation(slug);
    } catch (error) {
      observationReadError = String(error?.message || error || 'cached checkout health read failed');
    }
    if (observationReadError) {
      inspectionErrors.push(Object.freeze({ project: slug, error: observationReadError }));
    } else if (observation?.inspectionError) {
      inspectionErrors.push(Object.freeze({ project: slug, error: observation.inspectionError }));
    } else if (!observation) {
      inspectionErrors.push(Object.freeze({ project: slug, error: 'checkout health has not been inspected yet' }));
    }
    const canonicalBranch = String(
      observation?.branch
      || project?.settings?.worktree?.canonicalBranch
      || project?.gitPublish?.branch
      || project?.canonicalBranch
      || 'master',
    ).replace(/^refs\/heads\//, '');
    const health = buildCanonicalCheckoutHealth({
      slug,
      projectRoot: project.path,
      canonicalBranch,
      actualBranch: observation?.currentBranch || canonicalBranch,
      aheadCount: observation?.ahead || 0,
      behindCount: observation?.behind || 0,
      dirtyPaths: observation?.dirtyPaths || [],
      trackedDirtyPaths: observation?.trackedDirtyPaths || [],
      untrackedPaths: observation?.untrackedPaths || [],
      unpushedRows: observation?.unpushedRows || [],
      dependencyStatus: observation?.dependencyStatus || null,
      indexLock: observation?.indexLock || null,
    });
    const cachedIssues = incidentsByProject.get(slug) || [];
    const seenKinds = new Set(health.issues.map(issue => issue.kind));
    const issues = [...health.issues, ...cachedIssues.filter(issue => !seenKinds.has(issue.kind))];
    projectHealth.push(Object.freeze({
      ...health,
      healthy: issues.length === 0,
      severity: issues.some(issue => issue.severity === 'critical') ? 'critical' : issues.length ? 'warning' : 'ok',
      issues: Object.freeze(issues),
      summary: issues.map(issue => issue.message).join(' '),
      observedAt: observation?.observedAt || null,
      cached: true,
    }));
  }

  const issues = projectHealth.flatMap(health => health.issues.map(issue => Object.freeze({
    ...issue,
    project: health.slug,
    message: `${health.slug}: ${issue.message}`,
  })));
  return Object.freeze({
    healthy: issues.length === 0,
    severity: issues.some(issue => issue.severity === 'critical') ? 'critical' : issues.length ? 'warning' : 'ok',
    projects: Object.freeze(projectHealth),
    issues: Object.freeze(issues),
    inspectionErrors: Object.freeze(inspectionErrors),
    cacheOnly: true,
    gitProcessCount: 0,
    correctiveActionsAttempted: false,
  });
}
