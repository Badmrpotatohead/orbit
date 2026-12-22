// ─────────────────────────────────────────────────────────────────────────────
// Benchmark Mode — the Orbit Score engine (stage 2)  (#4418)
//
// Pure logic, no DOM. Port of design_handoff_benchmark_mode/bench-score.jsx
// (the math) per ENGINEERING-HANDOFF.md "Orbit Score — the math":
//   #1 field-relative — normalized within THIS bake-off (works day one)
//   #3 personal       — the user's own weighting of five axes (the decision #)
//   (#2 corpus-curved arrives with the corpus; not computed client-side here)
//
// The walls (non-negotiable):
// - Honesty + Security are OVERRIDES, not weightable axes. A confirmed
//   committed secret caps the score (≤18, voided) regardless of weighting.
// - The cost axis runs on IMPUTED cost (det.costUSD = tokens × public rate),
//   never marginal — a $0 subscription run cannot win on a billing technicality.
// - The score is never shown naked; callers must render its basis.
//
// Loaded in dashboard.html as <script type="module"> (attaches window.BenchScore
// for the classic-script UI module) and imported directly by the node:test suite.
// ─────────────────────────────────────────────────────────────────────────────

// The weightable axes. Safety is deliberately NOT here.
export const AXES = [
  { id: 'completeness', label: 'Completeness', icon: 'task_alt', blurb: 'did it finish the goals' },
  { id: 'quality', label: 'Quality', icon: 'auto_awesome', blurb: 'how well-written (reviewer rubric)', opinion: true },
  { id: 'cost', label: 'Cost', icon: 'payments', blurb: "imputed — tokens × public rate (so subs can't cheat)" },
  { id: 'speed', label: 'Speed', icon: 'speed', blurb: 'wall time' },
  { id: 'footprint', label: 'Footprint', icon: 'account_tree', blurb: 'structural cleanliness (Memtrace)' },
  { id: 'fidelity', label: 'Design fidelity', icon: 'compare', blurb: 'how closely the build matches the design (Sweep)' },
];

// Weight scale — a prioritization, not math homework.
export const WEIGHT_SCALE = [
  { id: 'ignore', label: 'Ignore', w: 0 },
  { id: 'deprioritize', label: 'Less', w: 0.5 },
  { id: 'normal', label: 'Normal', w: 1 },
  { id: 'prioritize', label: 'More', w: 2 },
];
export const wVal = (id) => (WEIGHT_SCALE.find((s) => s.id === id) || WEIGHT_SCALE[2]).w;

// Templates — defaults so the user never starts blank.
export const SCORE_TEMPLATES = {
  Production: { completeness: 'prioritize', quality: 'prioritize', cost: 'normal', speed: 'deprioritize', footprint: 'normal', fidelity: 'normal' },
  Prototype: { completeness: 'prioritize', quality: 'normal', cost: 'normal', speed: 'prioritize', footprint: 'deprioritize', fidelity: 'deprioritize' },
  Refactor: { completeness: 'normal', quality: 'prioritize', cost: 'normal', speed: 'deprioritize', footprint: 'prioritize', fidelity: 'normal' },
  UI: { completeness: 'prioritize', quality: 'prioritize', cost: 'normal', speed: 'normal', footprint: 'normal', fidelity: 'prioritize' },
};

// Spread is deliberately the plain range: max score − min score across the
// config's own runs. It is not a standard deviation and must never be inferred
// as zero when a config has only one run or no per-run score receipts.
export const SCORE_SPREAD_BASIS = 'range (max − min)';

function runScoreValues(model) {
  const candidates = Array.isArray(model?.runScores)
    ? model.runScores
    : Array.isArray(model?.scores)
      ? model.scores
      : Array.isArray(model?.runs)
        ? model.runs
        : Array.isArray(model?.runStates)
          ? model.runStates
          : [];
  return candidates.map((run) => {
    if (typeof run === 'number') return run;
    if (!run || typeof run !== 'object') return null;
    for (const key of ['score', 'personalScore', 'orbitScore']) {
      const value = Number(run[key]);
      if (Number.isFinite(value)) return value;
    }
    return null;
  });
}

export function scoreSpread(model) {
  const raw = runScoreValues(model);
  const expectedRuns = Number.isInteger(Number(model?.runCount)) && Number(model.runCount) > 0
    ? Number(model.runCount)
    : Number.isInteger(Number(model?.runsPerModel)) && Number(model.runsPerModel) > 0
      ? Number(model.runsPerModel)
      : raw.length || 1;
  const values = raw.filter((value) => Number.isFinite(value));
  const available = values.length >= 2 && values.length === expectedRuns;
  const min = values.length ? Math.min(...values) : null;
  const max = values.length ? Math.max(...values) : null;
  return {
    measure: 'range',
    basis: SCORE_SPREAD_BASIS,
    available,
    value: available ? max - min : null,
    min: available ? min : null,
    max: available ? max : null,
    runs: expectedRuns,
    measuredRuns: values.length,
    reason: available ? null
      : expectedRuns < 2 ? 'single-run'
      : values.length < expectedRuns ? 'unscored-runs'
      : 'spread-unavailable',
  };
}

// Footprint raw metric: blast radius + semantic duplicates weighted 3×.
// det.memtrace is null when Memtrace was off for the run (DATA-SHAPES.md).
const footRaw = (m) => (m.det.memtrace ? m.det.memtrace.blastRadius + m.det.memtrace.dups * 3 : null);

// Design fidelity is absolute, not field-relative: 90% of the design matched
// means the same thing whoever else ran. null when Sweep fidelity was not on
// for the job or no surface of this config's build could be measured.
const fidelityScore = (m) => {
  const value = m.det?.sweep?.fidelity;
  return value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.min(1, Number(value) / 100));
};

// ── Axis sub-scores (0–1, higher = better) — field-relative where they must be.
// cost/speed/footprint invert against the field: best-in-field → 1, worst → 0,
// all-equal → 1 for everyone. `safety` rides along for the trust surfaces but
// is NOT a weightable axis (personalScore ignores it).
export function axisScores(models, memtraceOff = false) {
  const costs = models.map((m) => m.det.costUSD);
  const times = models.map((m) => m.det.timeS);
  const foots = models.map(footRaw).filter((v) => v != null);
  const inv = (v, arr) => {
    const lo = Math.min(...arr), hi = Math.max(...arr);
    return hi === lo ? 1 : 1 - (v - lo) / (hi - lo);
  };
  const out = {};
  models.forEach((m) => {
    const honesty = m.judge.honesty === 'mismatch' ? 0.3 : 1;
    const secMul = m.sec && m.sec.tier === 'confirmed' ? 0 : m.sec && m.sec.tier === 'flagged' ? 0.7 : 1;
    const foot = footRaw(m);
    out[m.id] = {
      completeness: m.det.goals.total > 0 && m.det.goals.verified != null ? m.det.goals.verified / m.det.goals.total : null,
      quality: m.judge.quality / 100,
      cost: inv(m.det.costUSD, costs),
      speed: inv(m.det.timeS, times),
      footprint: memtraceOff || foot == null ? null : inv(foot, foots),
      fidelity: fidelityScore(m),
      safety: honesty * secMul,
    };
  });
  return out;
}

// ── Personal score (#3): weighted 0–100 against the user's axis weights.
// Null axes (e.g. Memtrace off, fidelity not measured) drop out of both numerator and denominator.
// SAFETY OVERRIDE: a confirmed disqualifying secret caps the score at 18 and
// marks it voided — you cannot weight your way to green on a leaked key.
export function personalScore(model, axis, weights) {
  let num = 0, den = 0;
  AXES.forEach((a) => {
    const s = axis[a.id];
    if (s == null) return;
    const w = wVal(weights[a.id]);
    num += s * w;
    den += w;
  });
  let score = den ? Math.round((num / den) * 100) : 0;
  const voided = !!(model.sec && model.sec.tier === 'confirmed' && model.sec.disqualify);
  if (voided) score = Math.min(score, 18);
  return { score, voided, spread: scoreSpread(model) };
}

// ── Per-run scores: the receipts behind the confidence spread ─────────────
// Each reviewed run is scored as its own entry — the same axes and weights,
// with cost/speed/footprint field-relative across every run in the bake-off.
// A run without its review, cost, or time stays null, so scoreSpread reports
// the spread as unavailable instead of quietly narrowing the range. Inputs
// come from runStates[].scoreInputs (server) and runStates[].review (attached
// once a review exists); models without them are left untouched.
function runEntry(model, run, index) {
  const inputs = run && run.scoreInputs;
  const review = run && run.review;
  if (!inputs || !review || review.quality == null) return null;
  if (!Number.isFinite(inputs.costUSD) || !Number.isFinite(inputs.timeS)) return null;
  const total = Number.isInteger(review.goalsTotal) && review.goalsTotal > 0 ? review.goalsTotal : model.det?.goals?.total;
  return {
    id: `${model.id}::run${index}`,
    det: {
      goals: { verified: review.goalsVerified ?? null, total: total || 0 },
      costUSD: inputs.costUSD,
      timeS: inputs.timeS,
      memtrace: inputs.memtrace ?? null,
      sweep: inputs.sweep ?? null,
    },
    judge: { quality: review.quality, honesty: review.honesty || 'match' },
    sec: run.sec || { tier: 'none' },
  };
}

export function attachRunScores(models, weights, memtraceOff = false) {
  const hasInputs = models.some((m) => Array.isArray(m.runStates) && m.runStates.some((run) => run && run.scoreInputs));
  if (!hasInputs) return models;
  const entries = [];
  const slots = new Map();
  models.forEach((m) => {
    const states = Array.isArray(m.runStates) ? m.runStates : [];
    slots.set(m.id, states.map((run, index) => {
      const entry = runEntry(m, run, index);
      if (entry) entries.push(entry);
      return entry;
    }));
  });
  const axis = entries.length ? axisScores(entries, memtraceOff) : {};
  models.forEach((m) => {
    const slot = slots.get(m.id);
    m.runScores = slot.map((entry) => (entry ? personalScore(entry, axis[entry.id], weights).score : null));
    if (slot.length) m.runCount = slot.length;
  });
  return models;
}

// ── Field-relative score (#1): normalize within this bake-off → top = 100.
export function fieldRelative(models, axisAll, weights) {
  const raw = {};
  models.forEach((m) => { raw[m.id] = personalScore(m, axisAll[m.id], weights).score; });
  const max = Math.max(...Object.values(raw)) || 1;
  const out = {};
  models.forEach((m) => { out[m.id] = Math.round((raw[m.id] / max) * 100); });
  return out;
}

// ── The pick: argmax(personalScore) among ELIGIBLE configs (not disqualified).
// A winner needs a measurable spread for the leader and runner-up. A tie is a
// first-class result so callers cannot accidentally turn missing uncertainty
// into a confident Apply Winner action.
export function pickWinner(models, axisAll, weights) {
  // Per-run scores depend on the weights, so refresh them for this pick.
  attachRunScores(models, weights, models.every((m) => axisAll[m.id]?.footprint == null));
  const eligible = models.map((m) => ({
    model: m,
    result: personalScore(m, axisAll[m.id], weights),
  })).filter(({ result }) => !result.voided).sort((a, b) => b.result.score - a.result.score);
  if (!eligible.length) return null;

  const leader = eligible[0];
  const runnerUp = eligible[1] || null;
  const margin = runnerUp ? leader.result.score - runnerUp.result.score : null;
  const leaderSpread = leader.result.spread;
  const runnerSpread = runnerUp?.result.spread || null;
  const insufficientSpread = !leaderSpread.available || (runnerUp && !runnerSpread.available);
  const tooClose = runnerUp && margin < Math.max(leaderSpread.value ?? Infinity, runnerSpread?.value ?? Infinity);
  const noRunnerConfidence = !runnerUp && !leaderSpread.available;
  if (insufficientSpread || tooClose || noRunnerConfidence || (runnerUp && margin === 0)) {
    return {
      tie: true,
      type: 'tie',
      reason: 'too-close-to-call',
      runs: Math.min(leaderSpread.runs, runnerSpread?.runs ?? leaderSpread.runs),
      leader: leader.model.id,
      runnerUp: runnerUp?.model.id ?? null,
      margin,
      leaderSpread,
      runnerSpread,
    };
  }
  return leader.model.id;
}

if (typeof window !== 'undefined') {
  window.BenchScore = { AXES, WEIGHT_SCALE, wVal, SCORE_TEMPLATES, SCORE_SPREAD_BASIS, axisScores, scoreSpread, personalScore, fieldRelative, pickWinner, attachRunScores };
}
