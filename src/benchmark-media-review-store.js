import { getBenchmarkJob } from './benchmark-store.js';
import { listJobRuns } from './benchmark-run-store.js';
import { normalizeMediaRubric, validateMediaScorecard, computeMediaAgreement, SAMPLED_FRAME_REVIEW } from './benchmark-media-rubric.js';

const ensured = new WeakSet();
export function ensureMediaReviewTables(db) {
  if (ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_media_scorecards (
      id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES benchmark_jobs(id),
      run_id INTEGER NOT NULL REFERENCES benchmark_runs(id),
      source TEXT NOT NULL CHECK(source IN ('model','human')),
      evaluator_model TEXT, scorecard TEXT, review_error TEXT,
      CHECK((scorecard IS NULL) != (review_error IS NULL)),
      CHECK((source = 'model' AND evaluator_model IS NOT NULL) OR (source = 'human' AND evaluator_model IS NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_media_scorecards_run ON benchmark_media_scorecards(job_id,run_id,source,id);
    CREATE TABLE IF NOT EXISTS benchmark_media_agreements (
      id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES benchmark_jobs(id),
      run_id INTEGER NOT NULL REFERENCES benchmark_runs(id), evaluator_model TEXT NOT NULL,
      model_scorecard_id INTEGER NOT NULL REFERENCES benchmark_media_scorecards(id),
      human_scorecard_id INTEGER NOT NULL REFERENCES benchmark_media_scorecards(id),
      agreement TEXT NOT NULL, UNIQUE(model_scorecard_id,human_scorecard_id)
    );
  `);
  ensured.add(db);
}

function decode(row) {
  return { id: row.id, jobId: row.job_id, runId: row.run_id, source: row.source,
    evaluatorModel: row.evaluator_model, scorecard: row.scorecard ? JSON.parse(row.scorecard) : null,
    reviewError: row.review_error };
}

// Append-only entry points deliberately fix the source; callers cannot patch
// another channel or replace history. The UI can submit any human subset.
export function saveHumanMediaScorecard(db, { jobId, runId, criteria }) {
  return save(db, { jobId, runId, criteria, source: 'human' });
}
export function saveModelMediaScorecard(db, { jobId, runId, criteria, evaluatorModel, visionCapability, reviewError = null }) {
  if (typeof evaluatorModel !== 'string' || !evaluatorModel.trim()) throw new Error('model evaluator id required');
  if (!reviewError && visionCapability?.effective !== 'supported') throw new Error('vision-capable evaluator resolution required');
  return save(db, { jobId, runId, criteria, source: 'model', evaluatorModel, visionCapability, reviewError });
}

function save(db, input) {
  ensureMediaReviewTables(db);
  const { jobId, runId, source, evaluatorModel = null, reviewError = null } = input;
  const job = getBenchmarkJob(db, jobId);
  const run = listJobRuns(db, jobId).find(r => r.id === runId);
  if (job?.type !== 'media' || !run) throw new Error('media run does not belong to this job');
  const mediaKind = job.config.media.mediaKind;
  const rubric = reviewError ? [] : normalizeMediaRubric(job.rubric, { mediaKind });
  const scorecard = reviewError ? null : {
    schemaVersion: 1, type: 'media', runId, source, evaluatorModel,
    reviewMode: mediaKind === 'video' ? SAMPLED_FRAME_REVIEW : 'image perceptual review',
    ...(source === 'model' ? { visionCapability: input.visionCapability } : {}),
    criteria: validateMediaScorecard(input.criteria, { rubric, source }),
  };
  return db.transaction(() => {
    const inserted = db.prepare(`INSERT INTO benchmark_media_scorecards
      (job_id,run_id,source,evaluator_model,scorecard,review_error) VALUES (?,?,?,?,?,?)`)
      .run(jobId, runId, source, evaluatorModel, scorecard ? JSON.stringify(scorecard) : null, reviewError);
    const id = Number(inserted.lastInsertRowid);
    if (scorecard) {
      // Compare against the latest opposite-channel scores, one per evaluator.
      const others = db.prepare(`SELECT * FROM benchmark_media_scorecards WHERE job_id=? AND run_id=?
        AND source != ? AND scorecard IS NOT NULL ORDER BY id DESC`).all(jobId, runId, source);
      const seen = new Set();
      for (const row of others) {
        const key = row.evaluator_model || 'human';
        if (seen.has(key)) continue;
        seen.add(key);
        const other = JSON.parse(row.scorecard);
        const model = source === 'model' ? scorecard : other;
        const human = source === 'human' ? scorecard : other;
        const agreement = computeMediaAgreement(model, human);
        db.prepare(`INSERT INTO benchmark_media_agreements
          (job_id,run_id,evaluator_model,model_scorecard_id,human_scorecard_id,agreement) VALUES (?,?,?,?,?,?)`)
          .run(jobId, runId, model.evaluatorModel, source === 'model' ? id : row.id,
            source === 'human' ? id : row.id, JSON.stringify(agreement));
      }
    }
    return { id, jobId, runId, source, evaluatorModel, scorecard, reviewError };
  })();
}

export function getMediaJobReviews(db, jobId) {
  ensureMediaReviewTables(db);
  const scorecards = db.prepare('SELECT * FROM benchmark_media_scorecards WHERE job_id=? ORDER BY id DESC').all(jobId).map(decode);
  const agreements = db.prepare('SELECT * FROM benchmark_media_agreements WHERE job_id=? ORDER BY id DESC').all(jobId).map(row => ({
    id: row.id, jobId: row.job_id, runId: row.run_id, evaluatorModel: row.evaluator_model,
    modelScorecardId: row.model_scorecard_id, humanScorecardId: row.human_scorecard_id, ...JSON.parse(row.agreement),
  }));
  // Job summaries count the newest score pair per run/evaluator, never repeated
  // human edits or judge retries as additional independent observations.
  const seen = new Set();
  const summaries = new Map();
  for (const agreement of agreements) {
    const key = JSON.stringify([agreement.runId, agreement.evaluatorModel]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!summaries.has(agreement.evaluatorModel)) summaries.set(agreement.evaluatorModel, { evaluatorModel: agreement.evaluatorModel, compared: 0, agreed: 0, criteria: new Map() });
    const summary = summaries.get(agreement.evaluatorModel);
    summary.compared += agreement.compared;
    summary.agreed += agreement.agreed;
    for (const c of agreement.criteria) {
      const entry = summary.criteria.get(c.criterionIndex) || { criterionIndex: c.criterionIndex, compared: 0, agreed: 0 };
      entry.compared++;
      if (c.agreement === 'agree') entry.agreed++;
      summary.criteria.set(c.criterionIndex, entry);
    }
  }
  const rate = c => ({ ...c, agreementRate: c.compared ? c.agreed / c.compared : null });
  return { scorecards, agreements, evaluatorAgreement: [...summaries.values()].map(s => rate({ ...s,
    criteria: [...s.criteria.values()].map(rate) })) };
}
