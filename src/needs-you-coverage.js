// Shared Needs You inspection-coverage contract for the inventory API and modal.
// Project-scoped salvage/remote failures stay on this path; they do not create a
// second inventory, registry, or health subsystem.

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function coverageKey(item) {
  return String(item?.project || '').trim();
}

export function mergeNeedsYouInspectionCoverage(...inspections) {
  const skippedByProject = new Map();
  const pendingByProject = new Map();
  const inspectionErrors = [];

  for (const inspection of inspections) {
    if (!inspection) continue;
    for (const skipped of asList(inspection.skippedProjects)) {
      const key = coverageKey(skipped);
      if (!key || skippedByProject.has(key)) continue;
      skippedByProject.set(key, skipped);
    }
    for (const error of asList(inspection.inspectionErrors)) {
      const project = coverageKey(error);
      if (!project) continue;
      inspectionErrors.push({
        project,
        error: error.error || error.reason || String(error),
      });
    }
    for (const pending of asList(inspection.inspectionPendingProjects)) {
      const key = coverageKey(pending);
      if (!key || pendingByProject.has(key)) continue;
      pendingByProject.set(key, {
        project: key,
        reason: pending.reason || 'not_yet_inspected',
      });
    }
  }

  const skippedProjects = [...skippedByProject.values()];
  const inspectionPendingProjects = [...pendingByProject.values()];
  return {
    skippedProjects,
    inspectionErrors,
    inspectionPendingProjects,
    countIsComplete: inspectionErrors.length === 0 && inspectionPendingProjects.length === 0,
  };
}

export function buildNeedsYouHttpBody({
  inventory,
  coverage,
  dismissedAlarmItems = [],
  generatedAt,
} = {}) {
  // NOTE for future edits: #6530's static guard
  // (tests/launch-recovery-needs-you-6530.test.mjs) requires `count:
  // items.length` to sit within 160 characters of the `items` binding below, so
  // explanation goes ABOVE the binding, never between it and the return.
  const items = asList(inventory?.needsYou);
  return {
    ok: true,
    count: items.length,
    countIsComplete: coverage?.countIsComplete === true,
    items,
    referenceItems: asList(inventory?.reference),
    dismissedItems: [...asList(inventory?.dismissed), ...asList(dismissedAlarmItems)],
    metrics: inventory?.metrics || {
      primaryActionableCount: items.length,
      suppressedTransientInformationalCount: asList(inventory?.reference).length,
      duplicateDownstreamCollapses: 0,
      oldestActionableAgeMs: null,
      selfResolvedWithoutUserAction: 0,
      preRegistrationRetryAttempts: 0,
      preRegistrationRetryOutcomes: { scheduled: 0, paused: 0, launched: 0, other: 0 },
    },
    inspectionErrors: asList(coverage?.inspectionErrors),
    skippedProjects: asList(coverage?.skippedProjects),
    inspectionPendingProjects: asList(coverage?.inspectionPendingProjects),
    generatedAt: generatedAt || new Date().toISOString(),
  };
}

export function respondToNeedsYouInventory({
  salvageInspection,
  sessionBranchInspection,
  remoteInspection,
  inventory,
  dismissedAlarmItems = [],
  generatedAt,
} = {}) {
  const coverage = mergeNeedsYouInspectionCoverage(salvageInspection, sessionBranchInspection, remoteInspection);
  return {
    status: 200,
    body: buildNeedsYouHttpBody({
      inventory,
      coverage,
      dismissedAlarmItems,
      generatedAt,
    }),
  };
}

export function respondToNeedsYouRequestFailure(error) {
  return {
    status: 500,
    body: {
      ok: false,
      count: null,
      error: error?.message || 'Needs You could not be loaded.',
    },
  };
}

export function needsYouEmptyHeadline(coverage = {}) {
  return coverage.countIsComplete === false ? 'No known items' : 'Nothing needs you';
}

export function needsYouEmptyDetail(coverage = {}) {
  return coverage.countIsComplete === false
    ? 'Known findings from inspected projects are shown. Inspection coverage is incomplete.'
    : 'Every project is clear of active human decisions.';
}

export function needsYouPartialWarningTitle(coverage = {}) {
  if (asList(coverage.inspectionErrors).length) return 'Some projects could not be inspected';
  if (asList(coverage.inspectionPendingProjects).length) return 'Some projects are still being inspected';
  return null;
}

export function needsYouCoverageDetailRows(coverage = {}) {
  return [
    ...asList(coverage.inspectionErrors).map(item => ({
      project: item.project,
      reason: item.error || item.reason || 'inspection failed',
    })),
    ...asList(coverage.inspectionPendingProjects).map(item => ({
      project: item.project,
      reason: item.reason || 'not_yet_inspected',
    })),
  ];
}

export function needsYouKnownCountLabel({ count, countIsComplete } = {}) {
  const known = Number(count) || 0;
  const noun = known === 1 ? 'item' : 'items';
  return countIsComplete === false ? `${known} known ${noun}` : `${known} ${noun}`;
}

export function renderNeedsYouCoverageWarning(coverage = {}, escapeHtml = value => String(value ?? '')) {
  const title = needsYouPartialWarningTitle(coverage);
  const details = needsYouCoverageDetailRows(coverage);
  if (!title || !details.length) return '';
  return `<div data-needs-you-coverage-warning><div>${escapeHtml(title)}</div><div>The count below is the known total, not a complete global count.</div><details><summary>Affected projects (${details.length})</summary>${details.map(item => `<div>${escapeHtml(item.project)}: ${escapeHtml(item.reason)}</div>`).join('')}</details></div>`;
}

export function renderNeedsYouModalBody({
  items = [],
  coverage = { countIsComplete: true },
  escapeHtml = value => String(value ?? ''),
  renderItem = item => `<article>${escapeHtml(item.title || item.key || 'item')}</article>`,
} = {}) {
  const warning = renderNeedsYouCoverageWarning(coverage, escapeHtml);
  if (!items.length) {
    return `${warning}<div data-needs-you-empty><div>${escapeHtml(needsYouEmptyHeadline(coverage))}</div><div>${escapeHtml(needsYouEmptyDetail(coverage))}</div></div>`;
  }
  return `${warning}${items.map(renderItem).join('')}`;
}
