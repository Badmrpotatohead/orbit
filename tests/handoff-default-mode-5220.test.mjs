import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as configModule from '../src/config.js';

const {
  HANDOFF_DEFAULT_MODE_MIGRATION_KEY,
  migrateHandoffDefaultModes,
  validateHandoffDefaultModes,
} = configModule;

const REGISTERED_PROJECTS = ['orbit', 'example-app', 'example-api', 'example-site'];

function configFor(slugs = REGISTERED_PROJECTS) {
  return {
    projects: Object.fromEntries(slugs.map(slug => [slug, { path: `C:/Projects/${slug}` }])),
  };
}

test('handoff ownership migration inherits shared rules for every unmigrated project', () => {
  const config = configFor();

  assert.equal(migrateHandoffDefaultModes(config, { warn() {} }), true);
  assert.equal(config[HANDOFF_DEFAULT_MODE_MIGRATION_KEY], true);
  for (const [slug, project] of Object.entries(config.projects)) {
    assert.equal(project.handoffDefaultMode, 'inherit', slug);
  }
});

test('handoff ownership is never keyed by project name', () => {
  // #8019: shipped defaults must not name any particular user's projects.
  assert.equal('HANDOFF_DEFAULT_OVERRIDE_PROJECTS' in configModule, false);
  const source = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  const start = source.indexOf('export function migrateHandoffDefaultModes');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  assert.doesNotMatch(body, /'override'/);
});

test('handoff ownership migration is idempotent and preserves an explicit value', () => {
  const config = configFor(['example-app', 'orbit']);
  config.projects['example-app'].handoffDefaultMode = 'override';

  assert.equal(migrateHandoffDefaultModes(config, { warn() {} }), true);
  assert.equal(config.projects['example-app'].handoffDefaultMode, 'override');
  assert.equal(config.projects.orbit.handoffDefaultMode, 'inherit');
  const once = JSON.stringify(config);
  assert.equal(migrateHandoffDefaultModes(config, { warn() {} }), false);
  assert.equal(JSON.stringify(config), once);
});

test('completed migration leaves absent ownership unmigrated and logs a warning', () => {
  const warnings = [];
  const config = configFor(['new-project']);
  config[HANDOFF_DEFAULT_MODE_MIGRATION_KEY] = true;

  assert.equal(migrateHandoffDefaultModes(config, { warn: message => warnings.push(message) }), false);
  assert.equal(Object.hasOwn(config.projects['new-project'], 'handoffDefaultMode'), false);
  assert.match(warnings[0], /unmigrated; ownership was not inferred/);
});

test('unknown handoff ownership values are rejected', () => {
  const config = configFor(['orbit']);
  config.projects.orbit.handoffDefaultMode = 'generated-stub';

  assert.throws(
    () => validateHandoffDefaultModes(config),
    /expected "inherit" or "override"/,
  );
  assert.throws(
    () => migrateHandoffDefaultModes(config, { warn() {} }),
    /expected "inherit" or "override"/,
  );
});

test('project settings UI uses the required plain-language ownership labels', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(dashboard, /Use Orbit's shared handoff rules/);
  assert.match(dashboard, /This project has its own handoff rules/);
  assert.match(dashboard, /Switching back to shared rules keeps that file on disk/);
  assert.match(dashboard, /saveHandoffDefaultMode/);
  assert.match(server, /handoffDefaultMode: projectConfig\.handoffDefaultMode/);
  assert.match(server, /handoffDefaultMode' && value === 'override'[\s\S]*scaffoldHandoffDefault/);
});

test('generated-stub detection is documented as scaffold repair only', () => {
  const scaffold = readFileSync(new URL('../src/project-scaffold.js', import.meta.url), 'utf8');
  assert.match(scaffold, /Scaffold-repair helper only/);
  assert.match(scaffold, /Never use file contents, markers, or this[\s\S]*to decide whether a project owns or inherits handoff rules/);
});
