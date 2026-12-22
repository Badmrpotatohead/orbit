import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
const schema = readFileSync(new URL('../src/agent-sessions/schema.js', import.meta.url), 'utf8');

function functionSource(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const bodyStart = dashboard.indexOf('{', dashboard.indexOf(')', start));
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(start, index + 1);
  }
  assert.fail(`could not bound ${name}`);
}

test('#7093 — an explicit group wins over a project, while a projectless row is Recent', () => {
  const context = vm.createContext({ Date, Number });
  vm.runInContext(functionSource('_apolloAgentSessionRowGroup'), context);
  const groupedProjectRow = vm.runInContext(`_apolloAgentSessionRowGroup({
    project: 'Orbit', projectKey: 'orbit', group: 'Release work', at: '2026-09-04T12:00:00.000Z'
  })`, context);
  assert.deepEqual({ ...groupedProjectRow }, { kind: 'group', key: 'group:Release work', label: 'Release work' },
    'moving a project row to a named group removes it from the inferred project container');
  const projectRow = vm.runInContext(`_apolloAgentSessionRowGroup({ project: 'Orbit', projectKey: 'orbit' })`, context);
  assert.deepEqual({ ...projectRow }, { kind: 'project', key: 'project:orbit', label: 'Orbit' });
  const recentRow = vm.runInContext(`_apolloAgentSessionRowGroup({ at: 'not-a-date' })`, context);
  assert.deepEqual({ ...recentRow }, { kind: 'recent', key: 'Earlier', label: 'Earlier' },
    'a row without a project is not assigned to an invented Ungrouped project');
  assert.equal((dashboard.match(/function _apolloAgentSessionRowGroup\s*\(/g) || []).length, 1,
    'one grouping function owns all project/group precedence');
});


test('#7093 — a collapsed project section survives a fresh durable-store read', () => {
  const database = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(database);
  database.prepare(`
    INSERT INTO agent_session_sidebar_sections (section_key, collapsed, updated_at)
    VALUES (?, ?, ?)
  `).run('project:orbit', 1, '2026-09-04T00:00:00.000Z');
  // A fresh query models the next renderer boot: no browser variable participates.
  const reloaded = database.prepare(`
    SELECT collapsed FROM agent_session_sidebar_sections WHERE section_key = ?
  `).get('project:orbit');
  assert.equal(reloaded.collapsed, 1);
});

test('#7093 — the status dot follows actionable Needs You queue rows, never the input lease', () => {
  const rows = functionSource('_apolloAgentSessionUnifiedRows');
  assert.match(rows, /needsYouQueueRowIds/);
  assert.match(rows, /pipelineQueueRowIds/);
  assert.doesNotMatch(rows, /grade:[\s\S]*hasLease/,
    'the lease says who may type, not whether a human decision is pending');
  assert.match(functionSource('_apolloAgentSessionLoadNeedsYouQueueRows'), /\/api\/needs-you/,
    'the grade reads the existing Needs You inventory');
  assert.match(routes, /pipelineQueueRowIdsForSession/,
    'a Session is linked only to its transferred Pipeline rows, not guessed by project or title');

  const context = vm.createContext({ Set, Array, Number, _apolloAgentSessionState: { needsYouQueueRowIds: new Set() } });
  vm.runInContext(functionSource('_apolloAgentSessionSetNeedsYouItems'), context);
  vm.runInContext(`_apolloAgentSessionSetNeedsYouItems([{ queueRowId: 71 }, { queueRowId: 'bad' }])`, context);
  assert.deepEqual([...context._apolloAgentSessionState.needsYouQueueRowIds], [71]);
});
