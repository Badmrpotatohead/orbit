// Explicit live QA: generates one paid artifact and performs one vision call.
// The human-channel entry is a declared QA input, never an actual user rating.
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createBenchmarkJobV2 } from '../../src/benchmark-store.js';
import { launchBenchmarkJob } from '../../src/benchmark-runner.js';
import { listJobRuns } from '../../src/benchmark-run-store.js';
import { saveHumanMediaScorecard, getMediaJobReviews } from '../../src/benchmark-media-review-store.js';

if (process.env.ORBIT_MEDIA_REVIEW_LIVE !== '1') throw new Error('Set ORBIT_MEDIA_REVIEW_LIVE=1 to run live QA');
if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required');
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
await mkdir(resolve('.orbit/tmp'), { recursive: true });
const root = await mkdtemp(resolve('.orbit/tmp/media-review-live-'));
const db = new Database(join(root, 'benchmark.sqlite'));
db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT,
  status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
  created_at TEXT, started_at TEXT, completed_at TEXT)`);
const media = { mediaKind: 'image', prompt: 'An elegant red origami dragon on a pale cream background, simple studio composition',
  aspectRatio: '1:1', resolution: '1024x1024' };
const rubric = [
  { kind: 'mechanical', label: 'Square', conformanceKey: 'aspectRatio' },
  { kind: 'perceptual', label: 'Dragon', passCondition: 'The subject looks like an origami dragon.' },
  { kind: 'perceptual', label: 'Red', passCondition: 'The dragon appears predominantly red.' },
];
const { id } = createBenchmarkJobV2(db, { project: 'orbit', type: 'media', prompt: media.prompt, media, rubric,
  configs: [{ provider: 'flux-schnell', model: 'flux-schnell' }], runs_per_model: 1, cap_usd: 0.20 });
await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root,
  getApiKey: () => process.env.OPENAI_API_KEY,
  reviewOptions: { evaluatorConfig: { provider: 'openai', model: 'gpt-4o', timeoutMs: 120000 } } });
const [run] = listJobRuns(db, id);
const model = getMediaJobReviews(db, id).scorecards.find(s => s.source === 'model');
const evidence = { jobId: id, runId: run.id, status: run.runStatus, artifact: run.artifacts,
  mechanical: run.conformance, modelScorecard: model, humanEntryPurpose: 'QA disagreement input; not an actual human judgment' };
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
assert.equal(run.runStatus, 'completed', run.error);
assert.ok(model?.scorecard, model?.reviewError || 'missing model scorecard');
const humanCriteria = model.scorecard.criteria.map((c, i) => ({ ...c,
  verdict: i === 0 ? (c.verdict === 'pass' ? 'fail' : 'pass') : c.verdict,
  perceptualNote: i === 0 ? 'Deliberate QA disagreement input; not an actual human judgment.' : 'QA agreement input; not an actual human judgment.',
}));
evidence.humanScorecard = saveHumanMediaScorecard(db, { jobId: id, runId: run.id, criteria: humanCriteria });
evidence.agreement = getMediaJobReviews(db, id).agreements[0];
assert.equal(evidence.agreement.agreementRate, 0.5);
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
console.log(`Evidence: ${join(root, 'evidence.json')}`);
db.close();
