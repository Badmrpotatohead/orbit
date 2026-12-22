import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');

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


test('#7202 — row menus expose an end action for runtime rows and reconciliation for ghosts', () => {
  const menu = functionSource('_apolloOpenRowActionsMenu');
  assert.match(menu, /_apolloAgentSessionCanEndFromSidebar\(row\)/);
  assert.match(menu, /_apolloAgentSessionIsGhost\(row\)/);
  assert.match(menu, /_apolloRowActionMenuItem\('end', 'End session', 'E'\)/);
  assert.match(menu, /_apolloRowActionMenuItem\('mark-ended', 'Mark ended', 'M'\)/);

  const execute = functionSource('_apolloRowActionExecute');
  assert.match(execute, /action === 'end'/);
  assert.match(execute, /action === 'mark-ended'/);
  const end = functionSource('_apolloRowActionEnd');
  assert.match(end, /window\.confirm/);
  assert.match(end, /reason: reconcile \? 'process-lost-on-reconcile' : 'user-requested'/);
  assert.match(dashboard, /runtimeKnown: true/);
  assert.match(dashboard, /runtimeKnown: false/);
  assert.match(dashboard, /processState: row\.process\?\.state/);
  assert.match(runtime, /processState: record\.endedAt \? 'ended' : 'running'/);
});
