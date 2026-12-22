import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { computeMediaAgreement } from '../benchmark-media-rubric.js';
import * as BenchScore from './benchmark-score.js';

const source = readFileSync(new URL('./benchmark-mode.js', import.meta.url), 'utf8');
const rubric = [{ kind: 'mechanical', label: 'Square', conformanceKey: 'aspectRatio' },
  { kind: 'perceptual', label: 'Warm palette', passCondition: 'The palette feels warm.' },
  { kind: 'perceptual', label: 'Simple composition', passCondition: 'The composition feels simple.' }];
const catalog = ['flux-schnell', 'flux-dev'].map(id => ({ id, label: id, provider: 'fal', surfaces: ['image'] }));
const job = { id: 73, type: 'media', status: 'completed', project: 'orbit', prompt: 'A warm landscape',
  runsPerModel: 2, configs: catalog.map(m => ({ label: m.label, model: m.id, provider: m.id })), rubric,
  config: { media: { mediaKind: 'image' } } };
const runs = [0, 1].flatMap(configIndex => [0, 1].map(sampleIndex => ({ id: 100 + configIndex * 2 + sampleIndex,
  configIndex, sampleIndex, status: 'done', artifacts: [{ filePath: 'C:\\private\\secret.png', path: 'private/artifact.png' }],
  mediaHealth: { probe: { exists: true, byteLength: 500, container: 'png', decodable: true, filePath: 'C:\\private\\secret.png' }, blankFrame: null },
  conformance: [{ key: 'aspectRatio', pass: true }, { key: 'resolution', pass: null }],
  det: { projectedUSD: 0.01, actualUSD: null, timeS: 3.2 } })));
const modelCriteria = rubric.flatMap((c, criterionIndex) => c.kind === 'perceptual' ? [{ criterionIndex, verdict: 'pass', perceptualNote: 'Fixture appearance judgment' }] : []);
const baseReviews = () => ({ scorecards: runs.map((r, i) => ({ id: i + 1, runId: r.id, source: 'model', evaluatorModel: 'fixture-vision', scorecard: { criteria: modelCriteria } })), agreements: [], evaluatorAgreement: [] });
const settle = async () => { for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve)); };

function setup(type = 'media') {
  const dom = new JSDOM('<div id="benchmark-mode-shell"></div>', { url: 'http://orbit.test', runScripts: 'outside-only' });
  const w = dom.window;
  const posts = [];
  let reviews = baseReviews();
  const displayedJob = type === 'media' ? job : { ...job, type, goals: [], verificationCmd: 'npm test',
    rubric: type === 'prose' ? [{ label: 'Warm palette', passCondition: 'The palette feels warm.' }] : [] };
  const results = type === 'media' ? [] : job.configs.map((config, i) => ({ id: config.model, name: config.label, by: 'fixture', type,
    det: { goals: { verified: 0, total: 0, claimed: 0 }, verify: { runs: [true], pass: 1 }, timeS: 3, costUSD: 0.01,
      tokIn: 10, tokOut: 20, linesAdded: 0, linesRemoved: 0, files: 0 },
    sec: { tier: 'clean', disqualify: false }, runStates: [{ id: 100 + i, status: 'done' }],
    criterionDetail: type === 'prose' ? [{ index: 0, pass: 1, fail: 0, verdicts: [{ verdict: 'pass', evidence: 'warm orange' }] }] : [] }));
  w.state = { activeProject: { slug: 'orbit' }, statuses: [{ slug: 'orbit', project: 'Orbit' }] };
  w.getActiveProject = () => w.state.activeProject;
  w.console.debug = () => {};
  w.fetch = async (url, opts = {}) => {
    let body = {};
    if (url === '/is/api/models') body = catalog;
    else if (opts.method === 'POST') {
      const payload = JSON.parse(opts.body); posts.push({ url, payload });
      if (url.endsWith('/human-score')) {
        const runId = Number(url.split('/').at(-2));
        const model = reviews.scorecards.find(c => c.source === 'model' && c.runId === runId);
        const human = { id: 20 + posts.length, source: 'human', runId, scorecard: { criteria: payload.criteria } };
        const agreement = { ...computeMediaAgreement({ evaluatorModel: 'fixture-vision', criteria: modelCriteria }, human.scorecard), runId, modelScorecardId: model.id, humanScorecardId: human.id };
        reviews = { scorecards: [human, ...reviews.scorecards], agreements: [agreement], evaluatorAgreement: [agreement] };
        body = reviews;
      } else body = { id: 73 };
    } else if (url === '/api/benchmark/jobs/73') body = { job: displayedJob, runs };
    else if (url.endsWith('/reviews')) body = { reviews: [], ...(type === 'media' ? { mediaReviews: reviews } : {}) };
    else if (url.includes('/results')) body = { status: 'completed', results, ...(type === 'media' ? { mediaReviews: reviews } : {}) };
    return { ok: true, json: async () => structuredClone(body) };
  };
  w.BenchScore = BenchScore; w.eval(source);
  return { dom, w, posts, h: w._benchHelpers, document: w.document };
}

test('media builder creates a two-model API job with explicit kinds and no code fields', async () => {
  const { dom, w, posts, document } = setup();
  try {
    w._benchNav('new', 'advanced');
    assert.ok(document.querySelector('[data-bench-type="media"]'));
    w._benchB('type', 'media'); await settle();
    assert.ok(document.querySelector('[data-bench-media-builder]'));
    assert.doesNotMatch(document.querySelector('[data-bench-media-builder]').textContent, /isolated.*code|verification command|responseFormat/);
    w._benchMediaB('model', 'flux-schnell', true); w._benchMediaB('model', 'flux-dev', true);
    w._benchB('prompt', 'A warm landscape');
    w._benchMediaB('addCriterion');
    w._benchMediaB('label', 0, 'Warm palette');
    w._benchB('run'); await settle();
    assert.equal(posts.length, 0, 'missing kind cannot silently submit');
    w._benchMediaB('kind', 0, 'perceptual');
    w._benchMediaB('passCondition', 0, 'The palette feels warm.');
    w._benchB('run'); await settle();
    const payload = posts[0].payload;
    assert.equal(payload.type, 'media'); assert.equal(payload.mode, 'api');
    assert.equal(payload.configs.length, 2); assert.equal(payload.runs_per_model, 3);
    assert.equal(payload.media.resolution, '1024x1024');
    assert.equal(payload.rubric[0].kind, 'perceptual');
    for (const key of ['responseFormat', 'verification_cmd', 'attachments', 'variationCount']) assert.equal(key in payload, false);
    assert.ok(document.querySelector('[data-bench-media-monitor]'));
  } finally { w._benchNav('new', 'advanced'); await settle(); dom.window.close(); }
});

test('capability picker rejects unsupported kind, aspect, resolution, duration and unknown limits', () => {
  const { dom, h } = setup();
  const media = { mediaKind: 'image', aspectRatio: '1:1', resolution: '1024x1024' };
  assert.equal(h.mediaCapabilityReason(catalog[0], media), '');
  for (const change of [{ mediaKind: 'video' }, { aspectRatio: '16:9' }, { resolution: '1080p' }]) assert.ok(h.mediaCapabilityReason(catalog[0], { ...media, ...change }));
  assert.ok(h.mediaCapabilityReason({ id: 'unknown', surfaces: ['image'] }, media));
  const video = { id: 'video', surfaces: ['video'], capabilities: { aspectRatios: ['1:1'], resolutions: ['1080p'], durations: [5] } };
  assert.ok(h.mediaCapabilityReason(video, { mediaKind: 'video', aspectRatio: '1:1', resolution: '1080p', durationSec: 10 }));
  dom.window.close();
});

test('code and prose builder state and rendering survive a media builder round trip unchanged', async () => {
  const { dom, w, document } = setup();
  for (const type of ['code', 'prose']) {
    w._benchNav('new', 'advanced'); w._benchB('type', type); await settle();
    const before = document.getElementById('benchmark-mode-shell').innerHTML;
    w._benchB('type', 'media'); await settle();
    w._benchMediaB('addCriterion'); w._benchMediaB('kind', 0, 'mechanical');
    w._benchB('type', type); await settle();
    assert.equal(document.getElementById('benchmark-mode-shell').innerHTML, before);
  }
  dom.window.close();
});

test('completed job with zero human input shows artifacts, unmeasured conformance and unavailable prices honestly', async () => {
  const { dom, w, document } = setup();
  w._benchNav('verdict', 73); await settle();
  const grid = document.querySelector('[data-bench-media-grid]');
  assert.ok(grid); assert.match(grid.textContent, /Status: completed/);
  assert.match(grid.textContent, /scored 0 of 4 cells/);
  assert.match(grid.querySelector('[data-media-agreement]').textContent, /not measured/);
  assert.equal(grid.querySelectorAll('img').length, 4);
  assert.equal(grid.querySelectorAll('[data-media-row]').length, 2);
  assert.match(grid.textContent, /Actual: unavailable/);
  assert.ok(grid.querySelector('[data-media-conformance="not measured"]'));
  assert.doesNotMatch(grid.innerHTML, /C:\\|file:\/\/|private\/artifact|Goals|Memtrace|Lines added/);
  for (const image of grid.querySelectorAll('img')) assert.match(image.getAttribute('src'), /^\/api\/benchmark\/jobs\/73\/runs\/\d+\/artifact$/);
  dom.window.close();
});

test('code and prose verdicts retain their existing dedicated rendering', async () => {
  for (const type of ['code', 'prose']) {
    const { dom, w, document } = setup(type);
    w._benchNav('verdict', 73); await settle();
    const text = document.getElementById('benchmark-mode-shell').textContent;
    assert.equal(document.querySelector('[data-bench-media-grid]'), null);
    assert.doesNotMatch(text, /Couldn't load benchmark|Human scores|Evaluator agreement/);
    if (type === 'prose') {
      assert.ok(document.querySelector('[data-bench-prose-criteria]'));
      assert.match(text, /Warm palette/);
    } else assert.match(text, /Goals|Verify/);
    dom.window.close();
  }
});

test('human partial scores use canonical indices/scale, preserve other drafts, and display only scored agreement', async () => {
  const { dom, w, document, posts } = setup();
  w._benchNav('verdict', 73); await settle();
  let form = document.querySelector('[data-media-cell="100"] form');
  assert.equal(form.querySelectorAll('fieldset').length, 2, 'only perceptual criteria');
  const other = document.querySelector('[data-media-cell="102"] form');
  other.elements.namedItem('note-1').value = 'Unsaved neighboring draft';
  form.elements.namedItem('verdict-1').value = 'fail'; form.elements.namedItem('note-1').value = 'Fixture human disagreement';
  await w._benchMediaScore({ preventDefault() {}, currentTarget: form }, 73, 100);
  assert.deepEqual(posts.at(-1).payload.criteria, [{ criterionIndex: 1, verdict: 'fail', perceptualNote: 'Fixture human disagreement' }]);
  assert.match(document.querySelector('[data-media-agreement]').textContent, /0% agreement \(0\/1 scored criteria\)/);
  assert.ok(document.querySelector('[data-media-disagreement="true"]'));
  w._benchMediaFilter(true);
  assert.equal(document.querySelector('[data-media-row="0"]').style.display, 'grid');
  assert.equal(document.querySelector('[data-media-row="1"]').style.display, 'none');
  w._benchMediaFilter(false);
  assert.equal(document.querySelector('[data-media-cell="102"] form').elements.namedItem('note-1').value, 'Unsaved neighboring draft');
  form = document.querySelector('[data-media-cell="100"] form');
  form.elements.namedItem('verdict-2').value = 'pass'; form.elements.namedItem('note-2').value = 'Fixture human agreement';
  await w._benchMediaScore({ preventDefault() {}, currentTarget: form }, 73, 100);
  assert.match(document.querySelector('[data-media-agreement]').textContent, /50% agreement \(1\/2 scored criteria\)/);
  assert.match(document.querySelector('[data-media-cell="100"]').textContent, /disagree/);
  form = document.querySelector('[data-media-cell="100"] form');
  form.elements.namedItem('verdict-1').value = ''; form.elements.namedItem('verdict-2').value = '';
  await w._benchMediaScore({ preventDefault() {}, currentTarget: form }, 73, 100);
  assert.match(document.querySelector('[data-media-agreement]').textContent, /not measured/);
  dom.window.close();
});

test('rejected artifacts cannot be picked, have no image, and video uses the range-serving route', async () => {
  const { dom, w, h, document } = setup();
  const previous = runs[0].status;
  try {
    runs[0].status = 'failed';
    w._benchNav('verdict', 73); await settle();
    const cell = document.querySelector('[data-media-cell="100"]');
    assert.equal(cell.querySelector('img'), null); assert.match(cell.textContent, /Generation failed/);
    assert.equal(document.querySelector('option[value="100"]').disabled, true);
    w._benchMediaChoice(73, 0, 'winner', '100');
    assert.equal(w.localStorage.getItem('orbit-media-choice:73:0'), null);
    w._benchMediaChoice(73, 0, 'winner', 'none');
    assert.equal(JSON.parse(w.localStorage.getItem('orbit-media-choice:73:0')).winner, 'none');
    assert.match(h.mediaVerdictHtml({ ...job, config: { media: { mediaKind: 'video' } } }, runs, {}), /<video controls preload="metadata" src="\/api\/benchmark/);
    assert.equal(h.mediaAccepted({ ...runs[1], mediaHealth: { probe: { ...runs[1].mediaHealth.probe, decodable: 'unknown' } } }), false);
    assert.equal(h.mediaPrice(null, 'Actual'), 'Actual: unavailable');
    assert.equal(h.mediaPrice(0, 'Actual'), 'Actual: $0.0000');
  } finally { runs[0].status = previous; dom.window.close(); }
});
