// ============================================================================
// Benchmark review fan-out — benchmark_reviews persistence (#4439)
// ----------------------------------------------------------------------------
// One row per (job, evaluation, run): one or two independently attributed
// scorecards for a single run. Each evaluator call receives only that run's
// evidence. Reviews NEVER write to benchmark_runs or stored det — this table
// is the only place evaluation output lands.
//
// evaluation_seq groups one fan-out pass over a job's runs; it is allocated
// as MAX(seq)+1 for the job inside the same transaction that inserts the
// rows, so concurrent passes can never collide on UNIQUE(job_id,
// evaluation_seq, run_id).
//
// SQLite discipline: no driver import — callers pass a better-sqlite3 handle
// (queue.getDb()). Table creation is lazy + additive.
// ============================================================================

let _tableEnsured = false;

/** Additive, idempotent, lazy — called at the top of every public function. */
export function ensureBenchmarkReviewsTable(db) {
  if (_tableEnsured) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_reviews (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id          INTEGER NOT NULL REFERENCES benchmark_jobs(id),
      evaluation_seq  INTEGER NOT NULL,
      run_id          INTEGER NOT NULL REFERENCES benchmark_runs(id),
      scorecard       TEXT,
      review_error    TEXT,
      evaluator_model TEXT,
      second_scorecard       TEXT,
      second_review_error    TEXT,
      second_evaluator_model TEXT,
      agreement              TEXT,
      quality_disputed       INTEGER DEFAULT 0,
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(job_id, evaluation_seq, run_id)
    );
  `);
  const reviewColumns = new Set(db.prepare(`PRAGMA table_info(benchmark_reviews)`).all().map((column) => column.name));
  for (const [name, ddl] of [
    ['second_scorecard', 'second_scorecard TEXT'],
    ['second_review_error', 'second_review_error TEXT'],
    ['second_evaluator_model', 'second_evaluator_model TEXT'],
    ['agreement', 'agreement TEXT'],
    ['quality_disputed', 'quality_disputed INTEGER DEFAULT 0'],
  ]) {
    if (!reviewColumns.has(name)) db.exec(`ALTER TABLE benchmark_reviews ADD COLUMN ${ddl}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_benchmark_reviews_job ON benchmark_reviews(job_id);`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_review_evaluations (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id             INTEGER NOT NULL REFERENCES benchmark_jobs(id),
      evaluation_seq     INTEGER NOT NULL,
      synthesis          TEXT,
      disputes           TEXT,
      evaluator_model    TEXT,
      consolidator_model TEXT,
      consolidate_error  TEXT,
      created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(job_id, evaluation_seq)
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_benchmark_review_evaluations_job ON benchmark_review_evaluations(job_id);`);
  _tableEnsured = true;
}

function parseJson(v, fallback) {
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

function rowToReview(row) {
  if (!row) return null;
  const review = {
    id: row.id,
    jobId: row.job_id,
    evaluationSeq: row.evaluation_seq,
    runId: row.run_id,
    scorecard: parseJson(row.scorecard, null),
    reviewError: row.review_error,
    evaluatorModel: row.evaluator_model,
    createdAt: row.created_at,
  };
  const dualJudge = row.second_scorecard != null || row.second_review_error != null || row.second_evaluator_model != null;
  if (dualJudge) {
    review.secondScorecard = parseJson(row.second_scorecard, null);
    review.secondReviewError = row.second_review_error;
    review.secondEvaluatorModel = row.second_evaluator_model;
    review.agreement = parseJson(row.agreement, null);
    review.qualityDisputed = !!row.quality_disputed;
  }
  return review;
}

function rowToEvaluation(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    evaluationSeq: row.evaluation_seq,
    synthesis: row.synthesis,
    disputes: parseJson(row.disputes, []),
    evaluatorModel: row.evaluator_model,
    consolidatorModel: row.consolidator_model,
    consolidateError: row.consolidate_error,
    createdAt: row.created_at,
  };
}

/**
 * Persist one evaluation pass: all per-run outcomes of a single fan-out,
 * inside ONE transaction that also allocates evaluation_seq = MAX(seq)+1
 * for the job. A run either has a validated scorecard or a review_error —
 * never a partial scorecard.
 *
 * @param {object} db
 * @param {number} jobId
 * @param {Array<{ runId:number, scorecard?:object|null, reviewError?:string|null,
 *                 evaluatorModel?:string|null, secondScorecard?:object|null,
 *                 secondReviewError?:string|null, secondEvaluatorModel?:string|null,
 *                 agreement?:object|null, qualityDisputed?:boolean }>} outcomes
 * @returns {{ evaluationSeq:number, reviewIds:number[] }}
 */
export function saveEvaluationPass(db, jobId, outcomes, evaluation = {}) {
  ensureBenchmarkReviewsTable(db);
  if (!Array.isArray(outcomes) || !outcomes.length) {
    throw new Error('saveEvaluationPass: outcomes must be a non-empty array');
  }
  const insert = db.prepare(`
    INSERT INTO benchmark_reviews
      (job_id, evaluation_seq, run_id, scorecard, review_error, evaluator_model,
       second_scorecard, second_review_error, second_evaluator_model, agreement, quality_disputed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvaluation = db.prepare(`
    INSERT INTO benchmark_review_evaluations
      (job_id, evaluation_seq, synthesis, disputes, evaluator_model, consolidator_model, consolidate_error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  let evaluationSeq = 0;
  const reviewIds = [];
  const txn = db.transaction(() => {
    const row = db.prepare(
      `SELECT COALESCE(MAX(evaluation_seq), 0) AS max_seq FROM benchmark_reviews WHERE job_id = ?`,
    ).get(jobId);
    evaluationSeq = Number(row.max_seq) + 1;
    for (const o of outcomes) {
      if (o.scorecard != null && o.reviewError != null) {
        throw new Error(`saveEvaluationPass: run ${o.runId} has both scorecard and reviewError`);
      }
      if (o.secondScorecard != null && o.secondReviewError != null) {
        throw new Error(`saveEvaluationPass: run ${o.runId} has both secondScorecard and secondReviewError`);
      }
      const info = insert.run(
        jobId, evaluationSeq, o.runId,
        o.scorecard == null ? null : JSON.stringify(o.scorecard),
        o.reviewError == null ? null : String(o.reviewError).slice(0, 4000),
        o.evaluatorModel ?? null,
        o.secondScorecard == null ? null : JSON.stringify(o.secondScorecard),
        o.secondReviewError == null ? null : String(o.secondReviewError).slice(0, 4000),
        o.secondEvaluatorModel ?? null,
        o.agreement == null ? null : JSON.stringify(o.agreement),
        o.qualityDisputed ? 1 : 0,
      );
      reviewIds.push(Number(info.lastInsertRowid));
    }
    insertEvaluation.run(
      jobId,
      evaluationSeq,
      evaluation.synthesis == null ? null : String(evaluation.synthesis).slice(0, 8000),
      evaluation.disputes == null ? null : JSON.stringify(evaluation.disputes),
      evaluation.evaluatorModel ?? outcomes.find((o) => o.evaluatorModel)?.evaluatorModel ?? null,
      evaluation.consolidatorModel ?? null,
      evaluation.consolidateError == null ? null : String(evaluation.consolidateError).slice(0, 4000),
    );
  });
  txn();
  return { evaluationSeq, reviewIds };
}

/** All review rows for a job, newest evaluation pass first. */
export function listJobReviews(db, jobId, { evaluationSeq = null } = {}) {
  ensureBenchmarkReviewsTable(db);
  const rows = evaluationSeq != null
    ? db.prepare(`
        SELECT * FROM benchmark_reviews WHERE job_id = ? AND evaluation_seq = ? ORDER BY run_id
      `).all(jobId, evaluationSeq)
    : db.prepare(`
        SELECT * FROM benchmark_reviews WHERE job_id = ? ORDER BY evaluation_seq DESC, run_id
      `).all(jobId);
  return rows.map(rowToReview);
}

export function listJobReviewEvaluations(db, jobId) {
  ensureBenchmarkReviewsTable(db);
  return db.prepare(`
    SELECT * FROM benchmark_review_evaluations WHERE job_id = ? ORDER BY evaluation_seq DESC
  `).all(jobId).map(rowToEvaluation);
}

/**
 * Summarize immutable review passes for API and UI consumers.  A pass is
 * advisory-invalid when it was judged without stamped evidence or when every
 * recorded goal received the same status; it remains readable and auditable.
 */
export function listJobReviewPasses(db, jobId) {
  ensureBenchmarkReviewsTable(db);
  const evaluations = new Map(listJobReviewEvaluations(db, jobId).map((item) => [item.evaluationSeq, item]));
  const groups = new Map();
  for (const review of listJobReviews(db, jobId)) {
    if (!groups.has(review.evaluationSeq)) groups.set(review.evaluationSeq, []);
    groups.get(review.evaluationSeq).push(review);
  }
  return [...groups.entries()].sort((a, b) => b[0] - a[0]).map(([evaluationSeq, reviews]) => {
    const evaluation = evaluations.get(evaluationSeq) || null;
    const scorecards = reviews.flatMap((review) => [review.scorecard, review.secondScorecard].filter(Boolean));
    const evidenceSources = [...new Set(scorecards.map((card) => card.evidenceSource).filter(Boolean))];
    const noEvidence = scorecards.some((card) => !card.evidenceSource);
    const statuses = scorecards.flatMap((card) => Array.isArray(card.goals) ? card.goals.map((goal) => goal.status) : []);
    const summary = {
      full: statuses.filter((status) => status === 'full').length,
      partial: statuses.filter((status) => status === 'partial').length,
      missed: statuses.filter((status) => status === 'missed').length,
    };
    const uniqueStatuses = new Set(statuses.filter(Boolean));
    const degenerate = statuses.length > 0 && uniqueStatuses.size === 1;
    const errorCount = reviews.filter((review) => review.reviewError).length
      + reviews.filter((review) => review.secondReviewError).length
      + (evaluation?.consolidateError ? 1 : 0);
    const pass = {
      evaluationSeq,
      evaluatorModel: evaluation?.evaluatorModel || reviews.find((review) => review.evaluatorModel)?.evaluatorModel || null,
      consolidatorModel: evaluation?.consolidatorModel || null,
      createdAt: evaluation?.createdAt || reviews[0]?.createdAt || null,
      evidenceSources,
      runCount: reviews.length,
      errorCount,
      summary,
      labels: {
        noEvidence,
        degenerate,
        degenerateCount: degenerate ? statuses.length : 0,
      },
      eligible: !noEvidence && !degenerate && errorCount === 0,
    };
    const evaluatorModels = [...new Set(reviews.flatMap((review) => [review.evaluatorModel, review.secondEvaluatorModel]).filter(Boolean))];
    if (evaluatorModels.length > 1) pass.evaluatorModels = evaluatorModels;
    return pass;
  });
}

export function getJobReviewEvaluation(db, jobId, evaluationSeq = null) {
  ensureBenchmarkReviewsTable(db);
  const row = evaluationSeq == null
    ? db.prepare(`
        SELECT * FROM benchmark_review_evaluations WHERE job_id = ? ORDER BY evaluation_seq DESC LIMIT 1
      `).get(jobId)
    : db.prepare(`
        SELECT * FROM benchmark_review_evaluations WHERE job_id = ? AND evaluation_seq = ?
      `).get(jobId, evaluationSeq);
  return rowToEvaluation(row);
}
