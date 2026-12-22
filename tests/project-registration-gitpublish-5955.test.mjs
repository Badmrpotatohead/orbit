import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-registration-gitpublish-5955-'));
const configDir = join(root, 'orbit-config');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const configPath = join(configDir, 'config.json');
const registrationModule = await import('../src/project-registration.js');
const { GIT_PUBLISH_MODES } = await import('../src/git-publish-state.js');

const { PROJECT_REGISTRATION_SOURCES, registerProject } = registrationModule;

test.after(() => rmSync(root, { recursive: true, force: true }));

function resetConfig(value = {}) {
  writeFileSync(configPath, JSON.stringify({
    port: 4853,
    settings: { onboardingMilestones: {} },
    projects: {},
    ...value,
  }, null, 2), 'utf8');
}

function crossNodeInput(slug, path, extra = {}) {
  return {
    slug,
    path,
    displayName: `Display ${slug}`,
    source: PROJECT_REGISTRATION_SOURCES.CROSS_NODE_IMPORT,
    sourceNode: 'Remote Mac',
    sourceNodeId: 'node-remote',
    ...extra,
  };
}

test('cross-node registration accepts a valid string gitPublish mode and persists the canonical policy', async () => {
  resetConfig();
  const projectPath = join(root, 'string-mode-project');
  const result = registerProject(crossNodeInput('string-mode', projectPath, {
    gitPublish: GIT_PUBLISH_MODES.PUSH_UPSTREAM,
  }));
  assert.equal(result.record.gitPublish.mode, GIT_PUBLISH_MODES.PUSH_UPSTREAM);
  await result.settlement;
});

test('cross-node registration accepts an object-form gitPublish policy, preserves supported data, canonicalizes mode', async () => {
  resetConfig();
  const projectPath = join(root, 'object-mode-project');
  const result = registerProject(crossNodeInput('object-mode', projectPath, {
    gitPublish: { mode: GIT_PUBLISH_MODES.COMMIT_ONLY, fetchTimeoutMs: 5000 },
  }));
  assert.equal(result.record.gitPublish.mode, GIT_PUBLISH_MODES.COMMIT_ONLY);
  assert.equal(result.record.gitPublish.fetchTimeoutMs, 5000);
  await result.settlement;
});

test('an invalid/unsupported gitPublish mode resolves to an explicit local-only policy', async () => {
  resetConfig();
  const projectPath = join(root, 'invalid-mode-project');
  const result = registerProject(crossNodeInput('invalid-mode', projectPath, {
    gitPublish: 'not-a-real-mode',
  }));
  assert.equal(result.record.gitPublish.mode, GIT_PUBLISH_MODES.COMMIT_ONLY);
  await result.settlement;
});

test('scaffolding without a supplied policy persists an explicit local-only decision', async () => {
  resetConfig();
  const projectPath = join(root, 'implicit-local-only-project');
  const result = registerProject(crossNodeInput('implicit-local-only', projectPath));
  assert.deepEqual(result.record.gitPublish, { mode: GIT_PUBLISH_MODES.COMMIT_ONLY });
  const stored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(stored.projects['implicit-local-only'].gitPublish, { mode: GIT_PUBLISH_MODES.COMMIT_ONLY });
  await result.settlement;
});

test('an unrelated unknown registration field is still rejected', () => {
  resetConfig();
  const projectPath = join(root, 'unknown-field-project');
  assert.throws(
    () => registerProject(crossNodeInput('unknown-field', projectPath, { totallyUnknownField: true })),
    /Unknown project registration field\(s\): totallyUnknownField/,
  );
});

test('server.js cross-node import route passes the source node effective gitPublish policy into registerProject', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /gitPublish:\s*publishBySlug\.get\(slug\)/);
});
