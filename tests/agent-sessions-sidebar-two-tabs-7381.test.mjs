import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
const mobileChat = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
const mobileSheet = readFileSync(new URL('../orbit-mobile/src/components/MobileAgentSessionSheet.tsx', import.meta.url), 'utf8');


test('#7381 — launches resolve a slug or folder identity and carry an optional name', () => {
  assert.match(routes, /function sessionProjectIdentity/);
  assert.match(routes, /migrateUnknownSessionProjects/);
  assert.match(routes, /sessionTitle: body\.sessionName \?\? body\.title/);
  assert.doesNotMatch(routes, /projectId: String\(body\.projectId \|\| 'unknown'\)/);
  assert.match(mobileSheet, /Name \(optional\)/);
  assert.match(mobileSheet, /sessionName: name\.trim\(\) \|\| undefined/);
  assert.match(mobileChat, /orbit-mobile-apollo-surface-tab/);
  assert.match(mobileChat, /onNewApolloThread: \(name\?: string\)/);
});
