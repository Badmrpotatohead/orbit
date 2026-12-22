// A dependency wait names what is missing and where.
//
// 2026-09-12: #7413, #7416 and #7418 waited 2.5 hours. The row read "Waiting for
// orbit#7412 authoritative baseline. No agent was registered; the claim-context
// resolver will recheck automatically." and the stall alarm read "Inspect
// dependency resolution and correct or explicitly override the wait". Neither
// said which commit was missing or from where. Launches now start from origin, so
// a dependency wait means exactly one thing: the dependency's commit is not on the
// upstream ref yet. Both surfaces say that.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { dependencyBaselineWaitUserMessage } from '../src/dependency-baseline-wait.js';
import { STALL_DETECTOR_CONDITIONS, createAutonomyStallDetector } from '../src/autonomy-stall-detector.js';

const COMMIT = 'a54e460387f492ede98a684ea2be312cf66824cd';

function blocker({ upstreamRef = 'refs/remotes/origin/master' } = {}) {
  const dependency = { label: 'orbit#7412', project: 'orbit', promptNumber: '7412', queueRowId: 12047, commit: COMMIT };
  return {
    code: 'DEPENDENCY_BASELINE_BLOCKED',
    lifecycleStage: 'claim-context',
    registered: false,
    dependencies: [dependency],
    missingDependencies: [dependency],
    baselineCommit: '08f0915340c9aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    upstreamRef,
    upstreamCommit: upstreamRef ? '08f0915340c9aaaaaaaaaaaaaaaaaaaaaaaaaaaa' : null,
    reason: `Dependency baseline blocked: missing orbit#7412 commit ${COMMIT}`,
  };
}

test('the row message names the dependency, its commit, and the upstream it has not reached', () => {
  const message = dependencyBaselineWaitUserMessage(blocker());
  assert.match(message, /#7412/);
  assert.match(message, /a54e46038/);
  assert.match(message, /origin\/master/);
  assert.match(message, /starts automatically/i);
  assert.doesNotMatch(message, /authoritative baseline|resolver will recheck/);
});

test('without a remote the message names the canonical branch instead of origin', () => {
  const message = dependencyBaselineWaitUserMessage(blocker({ upstreamRef: null }));
  assert.match(message, /#7412/);
  assert.match(message, /a54e46038/);
  assert.match(message, /canonical branch/);
  assert.doesNotMatch(message, /origin/);
});

test('the stall alarm names the unpublished commit when the dependency finished but is not on origin', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, content TEXT DEFAULT '', status TEXT NOT NULL,
    prompt_number TEXT, depends_on TEXT, metadata TEXT, created_at TEXT, updated_at TEXT, started_at TEXT
  );`);
  const old = '2026-09-12T23:50:00.000Z';
  db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
    VALUES (12047, 'orbit', 'completed', '7412', ?, ?)`).run(old, old);
  db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, depends_on, metadata, created_at, updated_at)
    VALUES (12048, 'orbit', 'waiting', '7413', '7412', ?, ?, ?)`)
    .run(JSON.stringify({ dependencyBaselineWait: blocker() }), old, old);
  const selected = STALL_DETECTOR_CONDITIONS.find(entry => entry.id === 'waiting-on-terminal-dependency');
  const events = [];
  const detector = createAutonomyStallDetector({
    db,
    projects: { orbit: { path: '/fixture/orbit', settings: { maxParallelSessions: 3 } } },
    settings: { maxParallelSessions: 3 },
    thresholds: { [selected.thresholdKey]: 0 },
    conditions: [selected],
    emit: event => events.push(event),
    inspectProjects: async () => [],
    now: () => Date.parse('2026-09-13T00:05:00.000Z'),
  });
  try {
    for (let cycle = 0; cycle < 3; cycle += 1) await detector.cycle();
    const alarm = events.find(event => event.phase === 'alarm');
    assert.ok(alarm, 'the wait alarms');
    assert.match(alarm.diagnosis, /q12048 \(Prompt #7413\)/);
    assert.match(alarm.diagnosis, /#7412/);
    assert.match(alarm.diagnosis, /a54e46038/);
    assert.match(alarm.diagnosis, /not on origin\/master/);
    assert.match(alarm.diagnosis, /launches automatically/i);
    assert.doesNotMatch(alarm.diagnosis, /Inspect dependency resolution/);
    assert.match(alarm.diagnosis, /Identify|Inspect|Correct/i);
    assert.match(alarm.diagnosis, /AU1 made no repair/);
  } finally {
    db.close();
  }
});
