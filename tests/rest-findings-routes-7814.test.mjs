import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const findingsRoutes = serverSource.slice(
  serverSource.indexOf("app.get('/api/findings/:project'") ,
  serverSource.indexOf("// GET /api/context/:project"),
);

test('findings REST routes resolve and forward the canonical authority object', () => {
  assert.match(findingsRoutes, /resolveRestRequestAuthority\(req/);
  assert.match(findingsRoutes, /forwardedCredential: \{ delegationAuthority: authority \}/);
  assert.doesNotMatch(findingsRoutes, /authority:\s*['"]operator['"]/);
  assert.match(findingsRoutes, /operator credential required for cross-node wiki actions/);
});

test('the desktop Wiki action uses the existing authenticated fetch wrapper', () => {
  assert.match(dashboardSource, /function authHeaders\(extra = \{\}\)/);
  assert.match(dashboardSource, /if \(token\) headers\.set\('Authorization', `Bearer \$\{token\}`\)/);
  assert.match(dashboardSource, /\/api\/findings\/\$\{encodeURIComponent\(slug\)\}\/move-home/);
});
