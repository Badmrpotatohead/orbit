// Dataset summaries use the standalone harness quantile convention.
export function assembleDatasetResults(records) {
  const groups = new Map();
  for (const r of records) {
    const key = JSON.stringify([r.datasetTask, r.configIndex]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const pct = (values, q) => {
    const sorted = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null;
  };
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const summaries = [...groups.values()].map(rs => {
    const grades = rs.map(r => r.datasetGrade || { valid: false, score: 0 });
    const scored = grades.filter(g => g.score != null);
    const costs = rs.map(r => r.egress?.costUSD);
    return {
      task: rs[0].datasetTask, configIndex: rs[0].configIndex, config: rs[0].label, model: rs[0].model,
      n: rs.length, validPct: grades.filter(g => g.valid).length / rs.length,
      meanScore: mean(scored.map(g => g.score)), ungraded: grades.filter(g => g.score == null).length,
      truncated: grades.filter(g => g.truncated).length, refusals: grades.filter(g => g.refusal).length,
      errors: rs.filter(r => r.error).length,
      p50ms: pct(rs.filter(r => r.egress).map(r => r.timingMs?.egress), 0.5), p90ms: pct(rs.filter(r => r.egress).map(r => r.timingMs?.egress), 0.9),
      usdPerCall: costs.every(c => c != null) ? mean(costs) : null,
      meanIn: mean(rs.filter(r => r.egress?.usage).map(r => r.egress.usage.input || 0)),
    };
  });
  return { summaries, cases: records.map(r => ({ task: r.datasetTask, caseId: r.datasetCaseId,
    configIndex: r.configIndex, config: r.label, model: r.model, runIndex: r.runIndex,
    runId: r.benchmarkRunId, grade: r.datasetGrade || { valid: false, score: 0 }, error: r.error })) };
}
