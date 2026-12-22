import { getBenchmarkJob } from './benchmark-store.js';
import { listJobRuns } from './benchmark-run-store.js';
import { assembleDatasetResults } from './benchmark-dataset-results.js';
import { attachCorpusRunReview } from './benchmark-corpus-consent.js';

// Manual scores can never overwrite an automatic answer-key grade.
export function scoreDatasetHumanRun(db, { jobId, runId, score }, { onCorpusReview = attachCorpusRunReview } = {}) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) throw new Error('human score must be a number from 0 to 1');
  const changed = db.transaction(() => {
    const job = getBenchmarkJob(db, jobId);
    if (job?.type !== 'dataset' || job.status !== 'completed') throw new Error('completed dataset job required');
    const run = listJobRuns(db, jobId).find(r => r.id === Number(runId));
    const c = job.config.tasks.find(c => c.id === run?.taskId);
    if (!run || !['human', 'judge'].includes(c?.grader)) throw new Error('only human/judge dataset cases accept manual scores');
    if (!run.det?.datasetGrade?.valid) throw new Error('invalid responses cannot receive a human score');
    const grade = { ...run.det.datasetGrade, score, scoreSource: 'human' };
    db.prepare('UPDATE benchmark_runs SET det = ? WHERE id = ?').run(JSON.stringify({ ...run.det, datasetGrade: grade }), run.id);
    const records = job.runs.map(r => r.benchmarkRunId === run.id ? { ...r, datasetGrade: grade } : r);
    const results = { ...job.results, dataset: assembleDatasetResults(records) };
    db.prepare('UPDATE benchmark_jobs SET runs = ?, results = ? WHERE id = ?')
      .run(JSON.stringify(records), JSON.stringify(results), jobId);
    return results.dataset;
  }).immediate();
  onCorpusReview(String(jobId), runId, { gradeStatus: 'graded', goalsVerified: null, goalsTotal: null, quality: score * 100 });
  return changed;
}
