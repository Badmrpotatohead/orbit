// #7937a — a completion with no local queue row must still be a History card.
//
// Today's /queue/all feed (days=1) returned active cards and zero History
// because completion logs were read only for projects that already had a
// selected row, and buildFromSnapshot then dropped every entry that did not
// resolve to one. These tests assert the final History cards, not the
// snapshot reader. A rowless card's dismissal identity is
// done-<project>-c<first 12 chars of the commit>. Prompt numbers are not ids.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildQueueAllCanonicalPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { readQueueAllWorkerSnapshots } from '../src/queue-all-worker-snapshots.js';
import { DatabaseSync as Database } from './helpers/sqlite.mjs';

const NOW_MS = Date.parse('2026-10-03T15:00:00.000Z');
const TODAY_AT = '2026-10-03 12:00:00';
const TODAY_ISO = '2026-10-03T12:00:00.000Z';
const WEEK_ISO = '2026-09-28T12:00:00.000Z';
const OLD_ISO = '2026-09-01T12:00:00.000Z';

// The dismissal id keeps the first 12 hex chars, so each fixture commit has
// to differ inside that prefix. A shared prefix would be one card.
const BETA_TODAY = 'bbb1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const GAMMA_TODAY = 'ccc2cccccccccccccccccccccccccccccccccccc';
const BETA_WEEK = 'bbb3bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BETA_OLD = 'bbb4bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const GAMMA_PROJECTION = 'ddd5dddddddddddddddddddddddddddddddddddd';
const ALPHA_ROW_COMMIT = 'aaa6aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const GAMMA_UNRESOLVED = 'eee7eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const BETA_UNDATED = 'bbb8bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const BETA_TODAY_ID = `done-beta-c${BETA_TODAY.slice(0, 12)}`;
const GAMMA_TODAY_ID = `done-gamma-c${GAMMA_TODAY.slice(0, 12)}`;
const BETA_WEEK_ID = `done-beta-c${BETA_WEEK.slice(0, 12)}`;
const BETA_OLD_ID = `done-beta-c${BETA_OLD.slice(0, 12)}`;
const GAMMA_PROJECTION_ID = `done-gamma-c${GAMMA_PROJECTION.slice(0, 12)}`;
const GAMMA_UNRESOLVED_ID = `done-gamma-c${GAMMA_UNRESOLVED.slice(0, 12)}`;
const BETA_UNDATED_ID = `done-beta-c${BETA_UNDATED.slice(0, 12)}`;

const TODAY = { activeOnly: false, showAll: false, days: 1, tab: null, limit: 200 };
const WEEK = { activeOnly: false, showAll: false, days: 7, tab: null, limit: 200 };
const ALL = { activeOnly: false, showAll: true, days: 7, tab: null, limit: null };
const ACTIVE_ONLY = { activeOnly: true, showAll: false, days: 1, tab: null, limit: 100 };

function completionEntry({ number, title, status = '✅ Shipped', date = null, commit = null, queueRowId = null }) {
  const lines = [
    `## PROMPT #${number} — ${title}`,
    `**Status:** ${status}`,
  ];
  if (date) lines.push(`**Date:** ${date}`);
  lines.push(`**Commit:** ${commit || 'none'}`);
  if (queueRowId != null) lines.push(`**Queue Row ID:** q${queueRowId}`);
  lines.push('**Notes:** Rowless history fixture.');
  lines.push('', '---', '');
  return lines.join('\n');
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-rowless-history-7937a-'));
  const orbitDir = join(root, 'orbit-home');
  mkdirSync(join(orbitDir, 'completion-projection'), { recursive: true });
  const projects = {};
  for (const slug of ['alpha', 'beta', 'gamma']) {
    const path = join(root, slug);
    mkdirSync(path, { recursive: true });
    projects[slug] = { path, display_name: slug[0].toUpperCase() + slug.slice(1), completionLog: 'COMPLETION_LOG.md' };
  }
  writeFileSync(join(projects.beta.path, 'COMPLETION_LOG.md'), [
    completionEntry({ number: 7001, title: 'Beta shipped today', date: TODAY_ISO, commit: BETA_TODAY }),
    completionEntry({ number: 7016, title: 'Beta shipped this week', date: WEEK_ISO, commit: BETA_WEEK }),
    completionEntry({ number: 7015, title: 'Beta shipped last month', date: OLD_ISO, commit: BETA_OLD }),
    completionEntry({ number: 7013, title: 'Beta undated ship', commit: BETA_UNDATED }),
  ].join('\n'));
  writeFileSync(join(projects.gamma.path, 'COMPLETION_LOG.md'), [
    completionEntry({ number: 7002, title: 'Gamma shipped today', date: TODAY_ISO, commit: GAMMA_TODAY }),
    completionEntry({ number: 7010, title: 'Gamma repeats beta commit', date: TODAY_ISO, commit: BETA_TODAY }),
    completionEntry({ number: 7011, title: 'Gamma repeats an alpha row commit', date: TODAY_ISO, commit: ALPHA_ROW_COMMIT }),
    completionEntry({ number: 7012, title: 'Gamma names a missing queue row', date: TODAY_ISO, commit: GAMMA_UNRESOLVED, queueRowId: 99999 }),
    completionEntry({ number: 7014, title: 'Gamma has no commit', date: TODAY_ISO, commit: 'none' }),
  ].join('\n'));
  writeFileSync(join(projects.alpha.path, 'COMPLETION_LOG.md'), '# Alpha\n\nNo rowless completions.\n');
  writeFileSync(join(orbitDir, 'completion-projection', 'gamma.json'), JSON.stringify({
    schema: 10,
    slug: 'gamma',
    head: 'head-gamma',
    commits: [{ hash: 'head-gamma' }],
    entries: [
      {
        number: '7020', status: 'completed', commit: GAMMA_PROJECTION, date: TODAY_ISO,
        finalState: 'SHIPPED', description: 'Gamma projection only',
      },
      {
        number: '7021', status: 'completed', commit: BETA_TODAY, date: TODAY_ISO,
        finalState: 'SHIPPED', description: 'Projection repeats beta commit',
      },
    ],
  }));
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      content TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      cleared_at TEXT,
      last_stream_activity_at TEXT,
      report_seen_at TEXT,
      report_status TEXT,
      report_summary TEXT,
      reported_commit_hash TEXT,
      commit_verified_at TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      terminal_reason TEXT,
      metadata TEXT,
      root_queue_row_id INTEGER,
      coordinator_id INTEGER,
      replaced_by_queue_id INTEGER,
      fallback_from INTEGER,
      parent_queue_row_id INTEGER,
      retry_of_queue_id INTEGER,
      depends_on TEXT
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY,
      project TEXT,
      commit_hash TEXT,
      queue_row_id INTEGER,
      root_queue_row_id INTEGER,
      is_task_commit INTEGER
    );
  `);
  const columns = [
    'id', 'project', 'prompt_number', 'content', 'status', 'verdict', 'verdict_source',
    'created_at', 'updated_at', 'started_at', 'completed_at', 'cleared_at',
    'last_stream_activity_at', 'report_seen_at', 'report_status', 'report_summary',
    'reported_commit_hash', 'commit_verified_at', 'commit_verified_hash', 'run_commit_hash',
    'integrated_commit_hash', 'terminal_reason', 'metadata', 'root_queue_row_id',
    'coordinator_id', 'replaced_by_queue_id', 'fallback_from', 'parent_queue_row_id',
    'retry_of_queue_id', 'depends_on',
  ];
  const insert = db.prepare(`INSERT INTO prompts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  const own = db.prepare(`INSERT INTO prompt_commit_ownership
    (project, commit_hash, queue_row_id, root_queue_row_id, is_task_commit) VALUES (?, ?, ?, ?, 1)`);
  const add = (source) => {
    const row = {
      project: 'alpha',
      prompt_number: String(source.id),
      content: `[Orbit] Prompt #${source.prompt_number || source.id} — ${source.caseName || source.status}`,
      created_at: TODAY_AT,
      updated_at: TODAY_AT,
      started_at: TODAY_AT,
      metadata: JSON.stringify({ title: source.caseName || `Row ${source.id}` }),
      root_queue_row_id: source.id,
      ...source,
    };
    insert.run(...columns.map((column) => row[column] ?? null));
    if (row.commit_verified_hash) own.run(row.project, row.commit_verified_hash, row.id, row.root_queue_row_id || row.id);
  };
  add({
    id: 1,
    prompt_number: '100',
    caseName: 'Alpha active run',
    status: 'running',
    completed_at: null,
  });
  add({
    id: 2,
    prompt_number: '200',
    caseName: 'Alpha completed row',
    status: 'completed',
    verdict: 'shipped',
    verdict_source: 'completion_log',
    completed_at: TODAY_AT,
    report_seen_at: TODAY_AT,
    report_status: 'Shipped',
    report_summary: 'Alpha row shipped.',
    commit_verified_at: TODAY_AT,
    commit_verified_hash: ALPHA_ROW_COMMIT,
    reported_commit_hash: ALPHA_ROW_COMMIT,
    run_commit_hash: ALPHA_ROW_COMMIT,
    terminal_reason: JSON.stringify({ state: 'SHIPPED', finalState: 'SHIPPED', headline: 'Shipped from the queue row' }),
  });
  for (let index = 0; index < 3; index += 1) {
    const predecessor = 10 + index;
    const successor = 20 + index;
    const predecessorCommit = `111111111111111111111111111111111111${String(predecessor).padStart(4, '0')}`;
    const successorCommit = `222222222222222222222222222222222222${String(successor).padStart(4, '0')}`;
    add({
      id: predecessor,
      prompt_number: String(8000 + index),
      caseName: `Retried predecessor ${predecessor}`,
      status: 'completed',
      verdict: 'superseded',
      completed_at: TODAY_AT,
      report_seen_at: TODAY_AT,
      report_status: 'Superseded',
      commit_verified_hash: predecessorCommit,
      reported_commit_hash: predecessorCommit,
      replaced_by_queue_id: successor,
      terminal_reason: JSON.stringify({ state: 'SUPERSEDED', finalState: 'SUPERSEDED', headline: 'Retried' }),
    });
    add({
      id: successor,
      prompt_number: String(8100 + index),
      caseName: `Retry successor ${successor}`,
      status: 'completed',
      verdict: 'shipped',
      completed_at: TODAY_AT,
      report_seen_at: TODAY_AT,
      report_status: 'Shipped',
      commit_verified_hash: successorCommit,
      reported_commit_hash: successorCommit,
      fallback_from: predecessor,
      parent_queue_row_id: predecessor,
      retry_of_queue_id: predecessor,
      terminal_reason: JSON.stringify({ state: 'SHIPPED', finalState: 'SHIPPED', headline: 'Successor shipped' }),
    });
  }
  for (let index = 0; index < 30; index += 1) {
    const id = 100 + index;
    const commit = `333333333333333333333333333333333333${String(id).padStart(4, '0')}`;
    add({
      id,
      prompt_number: String(3000 + index),
      caseName: `Alpha history ${index}`,
      status: 'completed',
      verdict: 'shipped',
      completed_at: TODAY_AT,
      report_seen_at: TODAY_AT,
      report_status: 'Shipped',
      commit_verified_hash: commit,
      reported_commit_hash: commit,
      terminal_reason: JSON.stringify({ state: 'SHIPPED', finalState: 'SHIPPED', headline: `History ${index}` }),
    });
  }
  return { root, orbitDir, projects, db };
}

async function buildFeed(fixture, params, dismissedIds = []) {
  const result = await buildQueueAllCanonicalPayload({
    dbReader: createQueueAllDbReader(fixture.db),
    readSnapshots: readQueueAllWorkerSnapshots,
    params,
    config: { projects: fixture.projects },
    nowMs: NOW_MS,
    dismissedIds,
    orbitDir: fixture.orbitDir,
  });
  return JSON.parse(result.body);
}

function historyItems(payload) {
  return payload.items.filter((item) => item.section === 'history');
}

function byId(payload, id) {
  return payload.items.find((item) => item.id === id) || null;
}

function loadHistoryWindow() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  for (const path of [
    '../src/modules/pipeline-item-contract.js',
    '../src/completion-verdict-reader.cjs',
    '../src/modules/pipeline-store.js',
  ]) {
    vm.runInContext(readFileSync(new URL(path, import.meta.url), 'utf8'), context, { filename: path });
  }
  const renderer = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const retryPredicate = renderer.match(/function _rpIsRetriedItem\(item\) \{[\s\S]*?\n\}/)?.[0];
  const windowEligibility = renderer.match(/function _rpPipelineItemEligibleForWindow\(item\) \{[\s\S]*?\n\}/)?.[0];
  const historyInclusion = renderer.match(/const _rpReducerIncludeItem = (function\(item\) \{[\s\S]*?\n  \});/)?.[1];
  assert.ok(retryPredicate && windowEligibility && historyInclusion, 'production History window predicates must stay source-loadable');
  context._rpPipelineReducerSectionForItem = (item) => context.OrbitPipelineStore.derivePresentation(item).section;
  vm.runInContext(`${retryPredicate}\n${windowEligibility}\nglobalThis.__rendererIncludesItem = ${historyInclusion};`, context, {
    filename: 'pipeline-rowless-history-predicates.js',
  });
  return {
    store: context.OrbitPipelineStore,
    includesItem: context.__rendererIncludesItem,
  };
}

const historyWindow = loadHistoryWindow();

function windowFingerprint(payload) {
  const included = payload.items.filter((item) => historyWindow.includesItem(item));
  const history = included.filter((item) => item.section === 'history');
  const hiddenPredecessors = payload.items.filter((item) => (
    item.section === 'history' && historyWindow.includesItem(item) === false
  ));
  const rendered = historyWindow.store.selectPipelineRenderWindow(included, 25, 25);
  const ids = historyItems(payload).map((item) => item.id);
  const commits = historyItems(payload).map((item) => String(item.commit || '').toLowerCase()).filter(Boolean);
  return {
    historyIds: ids,
    historyCommits: commits,
    eligibleHistory: history.length,
    hiddenPredecessors: hiddenPredecessors.map((item) => item.id).sort(),
    mounted: rendered.mountedCount,
    remaining: rendered.remainingCount,
    total: rendered.totalCount,
  };
}

test('#7937a Today and This week show rowless History from projects with no queue rows', async () => {
  const fixture = createFixture();
  try {
    const today = await buildFeed(fixture, TODAY);
    const week = await buildFeed(fixture, WEEK);
    const active = today.items.find((item) => item.queueRowId === 1);

    assert.ok(active, 'project A keeps its active card');
    assert.equal(active.project, 'alpha');
    assert.equal(active.section, 'running');
    assert.equal(active.status, 'running');

    const beta = byId(today, BETA_TODAY_ID);
    const gamma = byId(today, GAMMA_TODAY_ID);
    assert.ok(beta, 'beta rowless completion is a Today History card');
    assert.ok(gamma, 'gamma rowless completion is a Today History card');
    assert.equal(beta.section, 'history');
    assert.equal(gamma.section, 'history');
    assert.equal(beta.source, 'completion-log');
    assert.equal(gamma.source, 'completion-log');
    assert.equal(beta.project, 'beta');
    assert.equal(gamma.project, 'gamma');
    assert.equal(beta.commit, BETA_TODAY);
    assert.equal(gamma.commit, GAMMA_TODAY);
    assert.equal(beta.queueRowId ?? null, null);
    assert.equal(gamma.queueRowId ?? null, null);
    assert.equal(beta.id.startsWith('done-beta-q'), false);
    assert.doesNotMatch(beta.id, /7001/);
    assert.equal(byId(today, `done-gamma-q99999`), null, 'a missing queue row id is not a card identity');
    assert.ok(byId(today, GAMMA_UNRESOLVED_ID), 'an unresolved queue row id still uses the commit identity');
    assert.equal(byId(today, GAMMA_UNRESOLVED_ID).source, 'completion-log');
    assert.ok(byId(today, GAMMA_PROJECTION_ID), 'a rowless projection entry is a History card');
    assert.equal(byId(today, GAMMA_PROJECTION_ID).source, 'projection-cache');

    for (const payload of [today, week]) {
      assert.equal(byId(payload, BETA_OLD_ID), null, 'entries older than the window stay out');
      assert.equal(byId(payload, BETA_UNDATED_ID), null, 'an undated rowless entry is outside every bounded window');
      assert.equal(payload.items.some((item) => item.promptNumber === 7014 || item.promptNumber === '7014'), false);
    }
    assert.equal(byId(today, BETA_WEEK_ID), null, 'a this-week entry is outside Today');
    assert.ok(byId(week, BETA_WEEK_ID), 'This week includes the in-week rowless card');
    assert.ok(byId(week, BETA_TODAY_ID));
    assert.ok(byId(week, GAMMA_TODAY_ID));

    const all = await buildFeed(fixture, ALL);
    assert.ok(byId(all, BETA_OLD_ID), 'explicit all-history keeps the old dated entry');
    assert.ok(byId(all, BETA_UNDATED_ID), 'explicit all-history keeps an undated entry that has a commit');
    assert.ok(all.items.some((item) => item.queueRowId === 1), 'all-history keeps the active card');
  } finally {
    fixture.db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('#7937a a dismissed rowless card stays dismissed across rebuilds and windows', async () => {
  const fixture = createFixture();
  try {
    for (const params of [TODAY, WEEK, ALL, TODAY]) {
      const payload = await buildFeed(fixture, params, [BETA_TODAY_ID]);
      assert.equal(byId(payload, BETA_TODAY_ID), null, `dismissed beta card returned for ${JSON.stringify(params)}`);
      if (params !== ALL && params.days === 1) {
        assert.ok(byId(payload, GAMMA_TODAY_ID), 'dismissal of one commit does not hide another project');
      }
      assert.ok(payload.items.some((item) => item.queueRowId === 1));
    }
    const restored = await buildFeed(fixture, TODAY, []);
    assert.ok(byId(restored, BETA_TODAY_ID), 'clearing the dismissal brings the same card back');
  } finally {
    fixture.db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('#7937a refresh and window switches keep one card per commit and a stable 25-card page', async () => {
  const fixture = createFixture();
  try {
    const activeOnly = await buildFeed(fixture, ACTIVE_ONLY);
    assert.equal(historyItems(activeOnly).some((item) => item.project === 'beta' || item.project === 'gamma'), false);
    assert.ok(activeOnly.items.some((item) => item.queueRowId === 1 && item.section === 'running'));

    const seen = new Map();
    for (const name of ['today', 'week', 'all', 'today', 'week', 'all']) {
      const params = name === 'today' ? TODAY : name === 'week' ? WEEK : ALL;
      const fingerprint = windowFingerprint(await buildFeed(fixture, params));
      assert.equal(new Set(fingerprint.historyIds).size, fingerprint.historyIds.length, `${name} history ids are unique`);
      assert.equal(new Set(fingerprint.historyCommits).size, fingerprint.historyCommits.length, `${name} history commits are unique`);
      assert.equal(fingerprint.historyCommits.filter((commit) => commit === BETA_TODAY).length, name === 'today' || name === 'week' || name === 'all' ? 1 : 0);
      assert.equal(fingerprint.historyIds.includes(`done-beta-q2`) || fingerprint.historyIds.includes('done-alpha-q2'), true);
      const alphaRow = fingerprint.historyIds.filter((id) => id === 'done-alpha-q2');
      assert.equal(alphaRow.length, 1, 'the queue row keeps its row identity');
      assert.equal(fingerprint.historyIds.includes(BETA_TODAY_ID), true);
      assert.equal(fingerprint.historyIds.filter((id) => id.endsWith(BETA_TODAY.slice(0, 12))).length, 1);
      const previous = seen.get(name);
      if (previous) {
        assert.deepEqual(fingerprint, previous, `${name} changed across a refresh`);
      } else {
        seen.set(name, fingerprint);
      }
    }
    const today = seen.get('today');
    const week = seen.get('week');
    const all = seen.get('all');
    assert.ok(today.eligibleHistory > 25, `Today eligible History was ${today.eligibleHistory}`);
    assert.equal(today.mounted, 25);
    assert.equal(today.remaining, today.total - 25);
    assert.deepEqual(today.hiddenPredecessors, ['done-alpha-q10', 'done-alpha-q11', 'done-alpha-q12']);
    assert.ok(week.eligibleHistory > today.eligibleHistory, 'This week adds the in-week rowless card');
    assert.ok(all.eligibleHistory > week.eligibleHistory, 'All adds the older dated card');
    assert.equal(week.historyIds.includes(BETA_WEEK_ID), true);
    assert.equal(today.historyIds.includes(BETA_WEEK_ID), false);
    assert.equal(today.historyIds.includes(BETA_OLD_ID), false);
    assert.equal(all.historyIds.includes(BETA_OLD_ID), true);
    assert.equal(all.historyIds.includes(BETA_UNDATED_ID), true);
    assert.equal(today.mounted, week.mounted);
    assert.equal(week.mounted, all.mounted);
  } finally {
    fixture.db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
