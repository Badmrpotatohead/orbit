import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const mobileChat = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
const mobileSessions = readFileSync(new URL('../orbit-mobile/src/components/AgentSessions.tsx', import.meta.url), 'utf8');
const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
const mobileRoute = readFileSync(new URL('../src/routes/mobile-agent-sessions.js', import.meta.url), 'utf8');

function functionSource(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const bodyStart = dashboard.indexOf('{', dashboard.indexOf(')', match.index));
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(match.index, index + 1);
  }
  assert.fail(`could not bound ${name}`);
}

test('#7325 — Apollo and Agent Session rows partition deterministically', () => {
  const context = vm.createContext({ Array, Boolean, JSON, String });
  vm.runInContext(`${functionSource('_apolloAgentSessionRowIsRunning')}\n${functionSource('_apolloAgentSessionSidebarPartition')}\nglobalThis.partition = _apolloAgentSessionSidebarPartition;`, context);
  const rows = [
    { kind: 'chat', id: 'apollo-1', archived: false, project: 'orbit', title: 'Apollo thread', agentLabel: 'Apollo (no agent)', environment: 'local' },
    { kind: 'agent', id: 'session-local', archived: false, project: 'orbit', title: 'Local session', agentLabel: 'Claude Code', environment: 'local', processState: 'running', alive: true },
    { kind: 'agent', id: 'session-remote', archived: false, project: 'orbit', title: 'Remote session', agentLabel: 'Claude Code', environment: 'remote-a', nodeLabel: 'Ubuntu helper', processState: 'running', alive: true },
  ];
  context.rows = rows;
  const allFiltered = JSON.parse(vm.runInContext('JSON.stringify(partition(rows))', context));
  assert.deepEqual(allFiltered.apollo.map(row => row.id), ['apollo-1']);
  assert.deepEqual(allFiltered.sessions.map(row => row.id), ['session-local', 'session-remote']);
  const remoteFiltered = JSON.parse(vm.runInContext('JSON.stringify(partition(rows, { filterEnvironment: "remote-a", sidebarSearch: "missing" }))', context));
  assert.deepEqual(remoteFiltered.apollo, [], 'Apollo search applies only within Apollo threads');
  assert.deepEqual(remoteFiltered.sessions, [], 'search and Environment filters apply only to sessions');
});


test('#7325 — mobile Apollo keeps Apollo and Sessions in the drawer', () => {
  assert.match(mobileChat, /surfaceTab/);
  assert.match(mobileChat, /role="tablist" aria-label="Apollo workspace"/);
  assert.match(mobileChat, /apolloHistoryExpanded/);
  assert.match(mobileChat, /label="Projects"/);
  assert.match(mobileChat, /session\.nodeLabel \|\| 'This machine'/);
  assert.match(mobileSessions, /<AgentSessionMark \/>/);
  assert.match(mobileSessions, /selected\.nodeLabel \|\| 'This machine'/);
  assert.match(mobileApi, /nodeLabel\?: string/);
  assert.match(mobileRoute, /nodeLabel: session\.nodeLabel/);
});
