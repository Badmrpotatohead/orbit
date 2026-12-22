import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/git.js', import.meta.url), 'utf8');

test('legacy dirty-pull recovery action uses the single Update operation', () => {
  const start = dashboard.indexOf('function gitConfirmStashAllAndPull');
  const end = dashboard.indexOf('function gitStageAll', start);
  assert.match(dashboard.slice(start, end), /return gitPull/);
  assert.doesNotMatch(dashboard, /Stash All &amp; Pull/);
});

test('legacy recovery URL redirects to the guarded Update route', () => {
  const start = routes.indexOf("app.post('/api/git/:project/stash-all-pull'");
  const end = routes.indexOf('// GET /api/git/:project/stash-metadata', start);
  assert.match(routes.slice(start, end), /requireLocalhost, rejectBuildOnlyMutation/);
  assert.match(routes.slice(start, end), /res.redirect\(307/);
  assert.match(routes, /app.post\('\/git\/:project\/pull', requireLocalhostForDesktopMutation, rejectBuildOnlyMutation/);
});
