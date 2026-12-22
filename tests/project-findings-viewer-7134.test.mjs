import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { ensureProjectFindingsSchema, markProjectFinding, searchProjectFindings } from '../src/project-findings.js';
import { getRunFindingInstrumentation } from '../src/project-findings-instrumentation.js';

test('finding instrumentation returns the briefing and citation facts for a seeded run without transcript access', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    status TEXT,
    briefing_finding_ids TEXT,
    briefing_token_count INTEGER,
    briefing_checked_commit TEXT,
    briefing_degraded INTEGER,
    briefing_mode TEXT
  )`);
  ensureProjectFindingsSchema(db);
  db.prepare(`INSERT INTO prompts
    (id, project, status, briefing_finding_ids, briefing_token_count, briefing_checked_commit, briefing_degraded, briefing_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(41, 'orbit', 'completed', JSON.stringify(['finding-shown', 'finding-cited']), 417, 'a'.repeat(40), 0, 'on');
  db.prepare(`INSERT INTO project_findings
    (id, project, assertion, kind, scope, evidence, status, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('finding-shown', 'orbit', 'Shown but not cited', 'behavior', 'project', '[]', 'confirmed', 'shown');
  db.prepare(`INSERT INTO project_findings
    (id, project, assertion, kind, scope, evidence, status, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('finding-cited', 'orbit', 'Cited after briefing', 'behavior', 'project', '[]', 'lead', 'cited');
  db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, run_id, actor)
    VALUES (?, ?, 'cited', ?, ?)`)
    .run('finding-cited', 'orbit', 41, 'mcp-session:test');
  db.prepare(`INSERT INTO project_findings
    (id, project, assertion, kind, scope, evidence, status, origin_run, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('finding-self', 'orbit', 'Self citation', 'behavior', 'project', '[]', 'lead', null, 'self');
  db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, run_id, actor, self)
    VALUES (?, ?, 'cited', ?, ?, 1)`)
    .run('finding-self', 'orbit', 41, 'mcp-session:test');

  assert.deepEqual(getRunFindingInstrumentation(db, { project: 'orbit', runId: 41 }), {
    run_id: 41,
    project: 'orbit',
    shown_finding_ids: ['finding-shown', 'finding-cited'],
    cited_finding_ids: ['finding-cited'],
    recorded_finding_ids: [],
    briefing_tokens: 417,
    canonical_commit_checked: 'a'.repeat(40),
    degraded: false,
    briefing_mode: 'on',
    outcome_status: 'completed',
  });
  db.close();
});

test('finding instrumentation reads the actual dispatched findingsBriefing metadata shape', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    status TEXT,
    metadata TEXT
  )`);
  ensureProjectFindingsSchema(db);
  db.prepare('INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)')
    .run(42, 'orbit', 'completed', JSON.stringify({ findingsBriefing: {
      includedIds: ['finding-off'], tokenCount: 0, canonicalCommitChecked: null, degraded: false, mode: 'off',
    } }));
  assert.deepEqual(getRunFindingInstrumentation(db, { project: 'orbit', runId: 42 }), {
    run_id: 42,
    project: 'orbit',
    shown_finding_ids: ['finding-off'],
    cited_finding_ids: [],
    recorded_finding_ids: [],
    briefing_tokens: 0,
    canonical_commit_checked: null,
    degraded: false,
    briefing_mode: 'off',
    outcome_status: 'completed',
  });
  db.close();
});

test('the project Wiki page is a project-window tab with text-only cards, search, and retirement', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const wikiView = dashboard.slice(dashboard.indexOf('var _wikiState = new Map()'), dashboard.indexOf('window.wikiFocusRun = wikiFocusRun;'));

  // Registered as a project-window (PD) tab type, not the old context-viewer section.
  assert.match(dashboard, /\{ type: 'wiki',\s*label: 'Wiki'/);
  assert.match(dashboard, /innerTab === 'wiki'\)\s*loadPdWikiContent/);
  assert.doesNotMatch(dashboard, /aria-label="Wiki" class="px-8 py-6 border-b/);

  assert.match(wikiView, /safeFetch\(`\/api\/findings\/\$\{encodeURIComponent\(slug\)\}\/pilot`\)/);
  assert.match(wikiView, /safeFetch\(`\/api\/findings\/\$\{encodeURIComponent\(slug\)\}\?status=all\$\{/);
  assert.match(wikiView, /safeFetch\(`\/api\/findings\/\$\{encodeURIComponent\(slug\)\}\/activity/);
  assert.match(wikiView, /aria-label="Pilot"/);
  assert.match(wikiView, /aria-label="Findings"/);
  assert.match(wikiView, /aria-label="Activity"/);
  assert.match(wikiView, /Search findings/);
  assert.match(wikiView, /_wikiToggleGroup/);
  assert.match(wikiView, /Retire/);
  assert.match(wikiView, /_wikiRetireFinding/);
  assert.match(wikiView, /reason is required/i);
  assert.doesNotMatch(wikiView, /innerHTML\s*=\s*finding\.(assertion|detail)/);
  assert.doesNotMatch(wikiView, /deleteFinding|\/delete/);
});

test('Project Settings exposes one three-way findings briefing control with the pilot explanation', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /_psmSelect\('psm-findings-briefing', findingsBriefingOptions\)/);
  assert.match(dashboard, /value="on"[^>]*>On/);
  assert.match(dashboard, /value="off"[^>]*>Off/);
  assert.match(dashboard, /value="alternate"[^>]*>Alternate/);
  assert.match(dashboard, /keeps capture and findings tools active without briefing/i);
  assert.match(dashboard, /saveProjectSetting\(slug, 'findings\.briefing', findingsBriefingMode\)/);
});

test('Wiki status filter and retirement use the durable finding state transition', () => {
  const db = new DatabaseSync(':memory:');
  ensureProjectFindingsSchema(db);
  for (const [id, status, briefCount, citeCount, originRun] of [['active-finding', 'confirmed', 3, 2, 21], ['retired-finding', 'lead', 1, 0, 22]]) {
    db.prepare(`INSERT INTO project_findings
      (id, project, assertion, kind, scope, evidence, status, fingerprint, brief_count, cite_count, origin_run)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'orbit', `${id} assertion`, 'behavior', 'project', '[]', status, id, briefCount, citeCount, originRun);
  }

  const defaultList = searchProjectFindings(db, { project: 'orbit', query: '' });
  assert.deepEqual(defaultList.map(({ assertion, status, scope, brief_count, cite_count, origin_run }) => ({ assertion, status, scope, brief_count, cite_count, origin_run })), [
    { assertion: 'active-finding assertion', status: 'confirmed', scope: 'project', brief_count: 3, cite_count: 2, origin_run: 21 },
    { assertion: 'retired-finding assertion', status: 'lead', scope: 'project', brief_count: 1, cite_count: 0, origin_run: 22 },
  ]);
  assert.equal(markProjectFinding(db, {
    project: 'orbit', id: 'retired-finding', action: 'retired', reason: '', runId: null, actor: 'dashboard',
  }).error, 'reason_required');
  assert.equal(markProjectFinding(db, {
    project: 'orbit', id: 'retired-finding', action: 'retired', reason: 'No longer applies.', runId: null, actor: 'dashboard',
  }).status, 'retired');
  assert.deepEqual(searchProjectFindings(db, { project: 'orbit', query: '' }).map(row => row.id), ['active-finding']);
  assert.deepEqual(searchProjectFindings(db, { project: 'orbit', query: '', status: 'retired' }).map(row => row.id), ['retired-finding']);
  db.close();
});
