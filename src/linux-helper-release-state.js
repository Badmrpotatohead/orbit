// ============================================================
// Orbit — where this version's Linux helper is, right now
// ============================================================
// The helper is built by GitHub Actions from the same commit as the Windows
// release (`.github/workflows/linux-helper.yml`). Two places need to say
// where it has got to, in the same words:
//
//   * the publish step, which attaches a locally built helper when one exists
//     and otherwise records that CI owns it, and
//   * the Dispatch panel, which shows the helper's state beside the Windows
//     build while the operator waits.
//
// So the judgement lives here once, as pure functions over facts someone else
// gathered: the names already attached to the release, whether a local pair is
// staged, and the workflow runs GitHub reports. Nothing here shells out.
//
// A release is COMPLETE only when the Windows installer and the helper for the
// SAME version are both attached. A helper for any other version is refused by
// name rather than quietly counted.

import { orbitWindowsArtifactNames } from './modules/artifact-retention.js';
import { helperAssetNames, normalizeHelperVersion, parseHelperAssetName } from './linux-helper-release-asset.js';

/** The workflow that builds and attaches the helper. One file, one job. */
export const HELPER_WORKFLOW_FILE = 'linux-helper.yml';

/** The states the Dispatch panel can show, in the order they happen. */
export const HELPER_STATES = Object.freeze(['none', 'queued', 'building', 'published', 'failed', 'local']);

function refusal(code, message) {
  return Object.freeze({ code, message });
}

/**
 * Fold GitHub's workflow-run records for one release tag into a single state.
 * `runs` is whatever `gh run list --json ...` produced. Current runs execute
 * the trusted master workflow and carry the release tag in `displayTitle`;
 * historical tag-ref runs are still recognized through `headBranch`.
 */
export function classifyHelperWorkflowRuns(runs, { tag } = {}) {
  const wanted = String(tag || '').trim();
  const mine = (Array.isArray(runs) ? runs : [])
    .filter(run => !wanted
      || String(run?.displayTitle || '').trim() === `Linux helper ${wanted}`
      || String(run?.headBranch || '').trim() === wanted)
    .sort((a, b) => String(b?.createdAt || '').localeCompare(String(a?.createdAt || '')));
  if (!mine.length) return Object.freeze({ state: 'none', url: '', runId: null });

  // Any run still moving wins over a finished one: a retry is the live answer.
  const live = mine.find(run => ['queued', 'waiting', 'pending', 'requested', 'in_progress'].includes(String(run?.status || '').toLowerCase()));
  const chosen = live || mine[0];
  const status = String(chosen?.status || '').toLowerCase();
  const conclusion = String(chosen?.conclusion || '').toLowerCase();
  const url = String(chosen?.url || '');
  const runId = chosen?.databaseId ?? chosen?.id ?? null;
  if (status === 'in_progress') return Object.freeze({ state: 'building', url, runId });
  if (status && status !== 'completed') return Object.freeze({ state: 'queued', url, runId });
  if (conclusion === 'success') return Object.freeze({ state: 'published', url, runId });
  return Object.freeze({ state: 'failed', url, runId, conclusion: conclusion || 'unknown' });
}

/**
 * Judge the assets actually attached to a release. `assetNames` is the list of
 * names GitHub reports for the tag; `version` is the version being released.
 */
export function judgeReleaseAssets({ version, assetNames = [] } = {}) {
  const resolved = normalizeHelperVersion(version);
  const names = helperAssetNames(resolved);
  const windows = orbitWindowsArtifactNames(resolved);
  const attached = new Set((Array.isArray(assetNames) ? assetNames : []).map(name => String(name || '').trim()).filter(Boolean));

  const installer = windows[0] || '';
  const windowsMissing = windows.filter(name => !attached.has(name));

  const foreign = [...attached]
    .map(name => ({ name, parsed: parseHelperAssetName(name) }))
    .filter(entry => entry.parsed && entry.parsed.version !== resolved);
  if (foreign.length) {
    return Object.freeze({
      complete: false,
      windowsComplete: windowsMissing.length === 0,
      helperComplete: false,
      helperState: 'failed',
      missing: Object.freeze([...windowsMissing]),
      refusal: refusal(
        'helper_asset_version_mismatch',
        `The release for Orbit ${resolved} carries ${foreign[0].name}, which is the Linux helper for Orbit ${foreign[0].parsed.version}. Remove it; a release publishes only its own helper.`,
      ),
    });
  }

  const hasArchive = attached.has(names.archive);
  const hasManifest = attached.has(names.manifest);
  if (hasArchive !== hasManifest) {
    return Object.freeze({
      complete: false,
      windowsComplete: windowsMissing.length === 0,
      helperComplete: false,
      helperState: 'failed',
      missing: Object.freeze([...windowsMissing, hasArchive ? names.manifest : names.archive]),
      refusal: refusal(
        'helper_asset_pair_incomplete',
        `The Linux helper needs both ${names.archive} and ${names.manifest}; the release carries only ${hasArchive ? names.archive : names.manifest}.`,
      ),
    });
  }

  const helperComplete = hasArchive && hasManifest;
  const windowsComplete = windowsMissing.length === 0;
  return Object.freeze({
    complete: windowsComplete && helperComplete,
    windowsComplete,
    helperComplete,
    helperState: helperComplete ? 'published' : 'none',
    installer,
    missing: Object.freeze([...windowsMissing, ...(helperComplete ? [] : [names.archive, names.manifest])]),
    refusal: null,
  });
}

/**
 * One sentence for the Dispatch panel, next to the Windows build. `runs` may be
 * null when GitHub could not be reached — the state is then honest about not
 * knowing rather than claiming the helper is missing.
 */
export function describeHelperState({
  version,
  tag = null,
  assetNames = [],
  hasLocalAssets = false,
  runs = null,
  runsError = null,
} = {}) {
  let resolved;
  try {
    resolved = normalizeHelperVersion(version);
  } catch (error) {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'none', url: '', reason: error.message });
  }
  const release = judgeReleaseAssets({ version: resolved, assetNames });
  if (release.refusal) {
    return Object.freeze({
      key: 'linux-helper', pass: false, blocking: false, state: 'failed', url: '',
      code: release.refusal.code, reason: release.refusal.message,
    });
  }
  if (release.helperComplete) {
    return Object.freeze({
      key: 'linux-helper', pass: true, blocking: false, state: 'published', url: '',
      reason: `The Linux helper for ${resolved} is attached to this release.`,
    });
  }
  if (hasLocalAssets) {
    return Object.freeze({
      key: 'linux-helper', pass: true, blocking: false, state: 'local', url: '',
      reason: `A locally built Linux helper for ${resolved} is staged and will be attached when this release is published.`,
    });
  }
  const run = classifyHelperWorkflowRuns(runs, { tag: tag || `v${resolved}` });
  if (run.state === 'queued') {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'queued', url: run.url, reason: `The Linux helper for ${resolved} is queued in GitHub Actions.` });
  }
  if (run.state === 'building') {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'building', url: run.url, reason: `The Linux helper for ${resolved} is building in GitHub Actions.` });
  }
  if (run.state === 'failed') {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'failed', url: run.url, reason: `The Linux helper build for ${resolved} failed in GitHub Actions. Open the log, fix it, and publish again.` });
  }
  if (run.state === 'published') {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'failed', url: run.url, reason: `GitHub Actions finished the Linux helper for ${resolved}, but neither file is attached to this release. Open the log.` });
  }
  if (runsError) {
    return Object.freeze({ key: 'linux-helper', pass: false, blocking: false, state: 'none', url: '', reason: `GitHub could not be asked about the Linux helper for ${resolved}: ${runsError}` });
  }
  return Object.freeze({
    key: 'linux-helper', pass: false, blocking: false, state: 'none', url: '',
    reason: `No Linux helper for ${resolved} has been built yet. Publishing this release starts the ${HELPER_WORKFLOW_FILE} job.`,
  });
}
