import { compareReleaseVersions, normalizeReleaseVersion } from './rollback.js';

// The existing updates.lastRunVersion is the launch baseline. Success is shown
// for one launch; failures remain until dismissal so a renderer crash cannot
// silently swallow a failed install.
export function reconcileUpdateLaunch(updates = {}, runningVersion) {
  const current = normalizeReleaseVersion(runningVersion)?.raw;
  const previous = normalizeReleaseVersion(updates.lastRunVersion)?.raw;
  const intent = updates.installIntent;
  const receipt = updates.lastRollback;
  const order = previous ? compareReleaseVersions(current, previous) : 0;
  const rollback = order < 0 && receipt?.fromVersion === previous && receipt?.toVersion === current;
  let notice = updates.launchNotice?.kind === 'updated' ? null : updates.launchNotice || null;
  let outcome = null;
  if (order !== 0 || intent) {
    const targetVersion = intent?.targetVersion || current;
    const result = rollback ? 'rolled back'
      : intent ? (order !== 0 && compareReleaseVersions(current, targetVersion) >= 0 ? 'installed' : 'not installed')
        : order > 0 ? 'installed' : 'rolled back';
    const kind = rollback ? 'rollback' : order < 0 ? 'downgraded' : result === 'not installed' ? 'not-installed' : 'updated';
    notice = { kind, currentVersion: current, previousVersion: previous, targetVersion, updateFailed: result === 'not installed', reason: intent?.reason || null };
    outcome = { targetVersion, result, runningVersion: current, previousVersion: previous, source: intent?.source || (rollback ? 'rollback' : 'external'), startedAt: intent?.startedAt || null };
  }
  return { updates: { ...updates, lastRunVersion: current, installIntent: null, launchNotice: notice }, notice, outcome };
}
