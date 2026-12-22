// Sweep visual-fidelity quality layer for Benchmark — pure pieces
// (context/specs/sweep-benchmark-ux-addendum.md §2).
//
// A code benchmark can opt in to having each model's build checked by Sweep's
// visual lane against the project's frozen design references. This module owns
// the job-config shape, the per-run score, and the per-config aggregate. It has
// no imports so the store, results, and UI paths can use it without pulling in
// process spawning (that lives in benchmark-sweep.js).

export const SWEEP_FIDELITY_BASIS = 'sweep-visual-v1';
export const SWEEP_FIDELITY_ROUTES = Object.freeze(['auto', 'agy', 'claude', 'codex', 'sivants-credits', 'api']);
export const SWEEP_FIDELITY_MAX_SURFACES = 50;

// Points taken off a surface per visual finding. A surface with one high-severity
// miss (a missing sidebar, a wrong layout) lands at 75; four of them zero it.
export const SWEEP_SEVERITY_PENALTY = Object.freeze({ high: 25, med: 10, low: 3 });

// Visual-lane statuses that produce a score. Everything else (failed-capture,
// needs-setup, runtime-auth, not-ready, missing, quarantined, unanswered) means
// the build was not measured and is excluded rather than scored as zero.
const SCORED_STATUSES = new Set(['match', 'accepted', 'diff']);
const PERFECT_STATUSES = new Set(['match', 'accepted']);
// Findings from other lanes that can share a surface's list; fidelity is
// design-vs-build only.
const NON_FIDELITY_KINDS = new Set(['accessibility', 'accessibility-coverage', 'runtime-auth', 'ux-heuristic', 'smoke', 'functional', 'reachability']);
const SURFACE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

function round1(value) {
  return Math.round(value * 10) / 10;
}

/**
 * Normalize the job-level opt-in. Returns null when fidelity is off.
 * Accepts `true`, `{ enabled?, surfaces?, provider? }`, or a comma list of
 * surface ids in `surfaces`. Throws on malformed ids or unknown routes so a
 * typo fails job creation instead of silently checking nothing.
 */
export function normalizeSweepFidelityConfig(input) {
  if (input == null || input === false) return null;
  const raw = input === true ? {} : input;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sweepFidelity must be true or an object { surfaces?, provider? }');
  }
  if (raw.enabled === false) return null;
  const list = Array.isArray(raw.surfaces)
    ? raw.surfaces
    : (typeof raw.surfaces === 'string' ? raw.surfaces.split(',') : []);
  const surfaces = [...new Set(list.map((id) => String(id).trim()).filter(Boolean))];
  const bad = surfaces.filter((id) => !SURFACE_ID.test(id));
  if (bad.length) throw new Error(`sweepFidelity surfaces must be Sweep surface ids; invalid: ${bad.slice(0, 3).join(', ')}`);
  if (surfaces.length > SWEEP_FIDELITY_MAX_SURFACES) {
    throw new Error(`sweepFidelity checks at most ${SWEEP_FIDELITY_MAX_SURFACES} surfaces per run`);
  }
  const provider = String(raw.provider ?? 'auto').trim().toLowerCase() || 'auto';
  if (!SWEEP_FIDELITY_ROUTES.includes(provider)) {
    throw new Error(`sweepFidelity provider must be one of ${SWEEP_FIDELITY_ROUTES.join(', ')}`);
  }
  return { enabled: true, surfaces: surfaces.length ? surfaces : null, provider };
}

function severityCounts(findings) {
  const counts = { high: 0, med: 0, low: 0 };
  for (const finding of findings) {
    if (!finding || finding.informational === true || NON_FIDELITY_KINDS.has(finding.kind)) continue;
    // 'info' is context (e.g. an aggregate palette note), never a deduction;
    // an unlabeled finding counts as medium.
    if (finding.sev === 'info') continue;
    const sev = finding.sev === 'high' || finding.sev === 'med' || finding.sev === 'low' ? finding.sev : 'med';
    counts[sev] += 1;
  }
  return counts;
}

/**
 * Score one Sweep `check.js --check visual` envelope. Per surface: a match (or
 * an accepted diff) is 100; a diff loses SWEEP_SEVERITY_PENALTY points per
 * visual finding, floored at 0; any other status is unmeasured. The run's
 * fidelity is the mean over measured surfaces, or null when none were.
 * With `surfaceIds`, only those surfaces count: Sweep's verdict still lists
 * every target surface (as "missing") when a run was filtered.
 */
export function computeSweepFidelity(envelope, { surfaceIds = null } = {}) {
  const wanted = Array.isArray(surfaceIds) && surfaceIds.length ? new Set(surfaceIds) : null;
  const all = envelope?.verdict?.surfaces;
  const surfaces = Array.isArray(all) && wanted ? all.filter((surface) => wanted.has(surface?.surfaceId || surface?.id)) : all;
  if (!Array.isArray(surfaces)) {
    return { fidelity: null, reason: 'no-verdict', measuredSurfaces: 0, totalSurfaces: 0, surfaces: [], basis: SWEEP_FIDELITY_BASIS };
  }
  const rows = surfaces.slice(0, SWEEP_FIDELITY_MAX_SURFACES).map((surface) => {
    const status = String(surface?.lanes?.visual?.status || 'missing');
    const counts = severityCounts(Array.isArray(surface?.findings) ? surface.findings : []);
    let score = null;
    if (SCORED_STATUSES.has(status)) {
      const penalty = PERFECT_STATUSES.has(status) ? 0
        : counts.high * SWEEP_SEVERITY_PENALTY.high + counts.med * SWEEP_SEVERITY_PENALTY.med + counts.low * SWEEP_SEVERITY_PENALTY.low;
      score = Math.max(0, 100 - penalty);
    }
    return { id: String(surface?.surfaceId || surface?.id || 'unknown'), status, score, ...counts };
  });
  const measured = rows.filter((row) => row.score != null);
  const fidelity = measured.length ? round1(measured.reduce((sum, row) => sum + row.score, 0) / measured.length) : null;
  return {
    fidelity,
    reason: fidelity == null ? (rows.length ? 'no-surface-measured' : 'no-surfaces') : null,
    measuredSurfaces: measured.length,
    totalSurfaces: rows.length,
    surfaces: rows,
    basis: SWEEP_FIDELITY_BASIS,
  };
}

/**
 * Per-config aggregate across a config's runs: the median measured run's
 * fidelity (with that run's surface rows), plus how many runs were attempted
 * and measured. null when fidelity was never attempted for the config.
 */
export function aggregateSweepFidelity(dets) {
  const attempted = (dets || []).map((det) => det?.sweep).filter((block) => block && typeof block === 'object');
  if (!attempted.length) return null;
  const measured = attempted
    .filter((block) => Number.isFinite(Number(block.fidelity)) && block.fidelity !== null)
    .sort((a, b) => Number(a.fidelity) - Number(b.fidelity));
  if (!measured.length) {
    return { fidelity: null, reason: attempted[0].reason || 'not-measured', attemptedRuns: attempted.length, measuredRuns: 0, surfaces: [] };
  }
  const values = measured.map((block) => Number(block.fidelity));
  const mid = Math.floor(values.length / 2);
  const fidelity = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  const representative = measured[Math.floor((measured.length - 1) / 2)];
  return {
    fidelity: round1(fidelity),
    reason: null,
    attemptedRuns: attempted.length,
    measuredRuns: measured.length,
    measuredSurfaces: representative.measuredSurfaces ?? null,
    totalSurfaces: representative.totalSurfaces ?? null,
    surfaces: Array.isArray(representative.surfaces) ? representative.surfaces : [],
  };
}

/** Move a Sweep target's baseURL onto the per-run preview port, keeping its path. */
export function previewBaseUrl(targetBaseUrl, port) {
  const url = new URL(String(targetBaseUrl));
  url.protocol = 'http:';
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return url.href;
}
