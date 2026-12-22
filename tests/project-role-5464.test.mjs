import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  PROJECT_ROLE_BUILD_ONLY,
  PROJECT_ROLE_OWNED,
  isBuildOnlyProject,
  managedProjects,
  normalizeProjectRole,
  validateProjectRoles,
} from '../src/project-role.js';

const source = (relativePath) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('project roles default to owned and build-only remains opt-in', () => {
  assert.equal(normalizeProjectRole(undefined), PROJECT_ROLE_OWNED);
  assert.equal(normalizeProjectRole('owned'), PROJECT_ROLE_OWNED);
  assert.equal(normalizeProjectRole('build-only'), PROJECT_ROLE_BUILD_ONLY);
  assert.equal(normalizeProjectRole('author'), null);
  assert.equal(isBuildOnlyProject({}), false);
  assert.equal(isBuildOnlyProject({ role: 'build-only' }), true);
  assert.deepEqual(Object.keys(managedProjects({
    owned: { path: 'owned' },
    builder: { path: 'builder', role: 'build-only' },
  })), ['owned']);
});

test('invalid explicit roles fail config validation', () => {
  assert.doesNotThrow(() => validateProjectRoles({ projects: { legacy: {}, builder: { role: 'build-only' } } }));
  assert.throws(
    () => validateProjectRoles({ projects: { broken: { role: 'writer' } } }),
    /Invalid project role for "broken"/,
  );
});

test('server gates authoring, audit, projection, finalizer, and queue paths', () => {
  const server = source('src/server.js');
  for (const required of [
    "reason: 'build_only'",
    'isBuildOnlyProject(projectConfig)',
    'managedProjects(allProjects)',
    'managedProjects(appConfig.projects || {})',
    "code: 'BUILD_ONLY_PROJECT'",
    'build-only project rejected local runner launch',
    '_auditWatcherHandle.unwatch',
    'backfillAudits({ projects: ownedProjects }',
  ]) {
    assert.ok(server.includes(required), `missing build-only server gate: ${required}`);
  }

  const gitRoutes = source('src/routes/git.js');
  assert.ok(gitRoutes.includes('rejectBuildOnlyMutation'));
  assert.match(gitRoutes, /app\.post\('\/git\/:project\/fetch', async/);
  assert.match(gitRoutes, /app\.post\('\/git\/:project\/commit', rejectBuildOnlyMutation/);

  const mcp = source('src/mcp-server.js');
  assert.ok(mcp.includes('if (isBuildOnlyProject(project)) return buildOnlyToolError(args.project)'));
  assert.ok(mcp.includes('buildOnlyProjectForPath(resolved)'));
});

test('settings and both import surfaces expose the build-only role', () => {
  const dashboard = source('src/dashboard.html');
  assert.ok(dashboard.includes("Build-only (this machine builds it but doesn't manage it)"));
  assert.ok(dashboard.includes("role: card.buildOnly ? 'build-only' : 'owned'"));
  assert.ok(dashboard.includes('roles: Object.fromEntries(selectedCandidates.map'));

  const settings = source('src/routes/settings.js');
  assert.ok(settings.includes("role must be \"owned\" or \"build-only\""));
  assert.ok(settings.includes("requestedRole === 'build-only'"));

  const electron = source('electron/main.js');
  assert.ok(electron.includes('if (!buildOnly)'));
  assert.ok(electron.includes('role,'));
});

test('dispatch and release routing remain role-agnostic', () => {
  for (const path of [
    'src/modules/remote-build-client.js',
    'src/modules/build-runner.js',
    'src/modules/publish-runner.js',
    'src/routes/release.js',
  ]) {
    assert.equal(source(path).includes('isBuildOnlyProject'), false, `${path} must continue accepting build-only targets`);
  }
});
