/**
 * Enforce the visual contract for authored Security references.
 *
 * Sweep deliberately allows reference-less surfaces to report needs-setup. A
 * reference-backed surface must be captured in the latest requested run. A
 * raw structural diff is accepted only when Sweep's visual judge explicitly
 * marks every actionable finding out of scope and records an overall visual
 * match. Missing or ambiguous adjudication is a failure.
 */
export function checkSecurityVisualSummary(summary, authoredSurfaceIds, selectedSurfaceIds = null, surfaceReports = {}) {
  const authored = new Set(authoredSurfaceIds);
  const selected = selectedSurfaceIds ? new Set(selectedSurfaceIds) : authored;
  const expected = [...authored].filter(id => selected.has(id));
  const failures = [];

  if (!summary || typeof summary !== 'object') {
    return { ok: false, failures: ['Sweep did not produce a visual diff summary.'] };
  }

  const latestRun = summary.latestRun;
  if (!latestRun) {
    failures.push('Sweep did not record a latest visual run.');
  } else if (!selectedSurfaceIds && latestRun.scope !== 'full') {
    failures.push('Sweep visual run was not full coverage.');
  }

  const checked = new Set(latestRun?.checkedSurfaceIds || []);
  const surfaces = new Map((Array.isArray(summary.surfaces) ? summary.surfaces : []).map(surface => [surface.id, surface]));
  for (const id of expected) {
    if (!checked.has(id)) {
      failures.push(`${id}: authored reference was not checked in the latest visual run.`);
      continue;
    }
    const surface = surfaces.get(id);
    if (!surface) {
      failures.push(`${id}: authored reference is missing from the visual summary.`);
      continue;
    }
    if (surface.status !== 'match') {
      if (surface.status !== 'diff') {
        failures.push(`${id}: authored reference status is ${surface.status || 'unknown'}.`);
      } else {
        const report = surfaceReports[id] || surfaceReports.get?.(id);
        if (!report || typeof report !== 'object') {
          failures.push(`${id}: authored reference diff is missing its detailed visual report.`);
        } else if (report.id !== id || report.status !== 'diff') {
          failures.push(`${id}: detailed visual report does not match the requested diff surface.`);
        } else if (report.evidenceLayers?.vlm?.status !== 'judged' || report.vlm?.driftVerdict !== 'match' || !Array.isArray(report.vlm?.items)) {
          failures.push(`${id}: authored reference diff does not have an explicit VLM match verdict.`);
        } else if (report.vlm.items.length > 0) {
          failures.push(`${id}: VLM reported actionable visual finding "${report.vlm.items[0]?.title || 'untitled'}".`);
        } else if (!Number.isInteger(report.actionableCount) || report.actionableCount < 0 || !Array.isArray(report.items)) {
          failures.push(`${id}: authored reference diff has incomplete actionable finding evidence.`);
        } else {
          // Sweep interleaves informational structural context and actionable
          // findings, so actionableCount is not an array slice boundary.
          const actionable = report.items.filter(item => item?.sev !== 'info');
          const unresolved = actionable.find(item => item?.vlmDecision?.decision !== 'out');
          if (actionable.length !== report.actionableCount) {
            failures.push(`${id}: authored reference diff has incomplete actionable finding evidence.`);
          } else if (unresolved) {
            const decision = unresolved?.vlmDecision?.decision || 'missing';
            failures.push(`${id}: actionable visual finding "${unresolved.title || 'untitled'}" has VLM decision ${decision}.`);
          }
        }
      }
    }
    if (!surface.runEvidence?.design) {
      failures.push(`${id}: authored reference image is missing from visual evidence.`);
    }
  }

  return { ok: failures.length === 0, failures };
}
