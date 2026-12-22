import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import {
  buildProjectScaffoldPlan,
  getScaffoldFileEntries,
  migrateLegacyClaudeReferenceRule,
  resolveScaffoldSelection,
  writeProjectScaffold,
} from '../src/project-scaffold.js';
import {
  renderReferenceDeltaTemplate,
  renderReferenceRegistryTemplate,
} from '../src/reference-staleness.js';

const ROOT = mkdtempSync(join(tmpdir(), 'orbit-scaffold-5279-'));
const REQUIRED = new Set([
  '.mcp.json',
  'ORBIT.md',
  'COMPLETION_LOG.md',
  '.sweep/surfaces.js',
  '.claude/settings.json',
  'context/core/sample-app-reference-delta.md',
]);
const FLOW_FILES = [
  'tests/e2e/README.md',
  'tests/e2e/example.e2e.mjs',
  'tests/e2e/schema/README.md',
  '.github/workflows/flow-tests.yml',
];

function reset(name) {
  const dir = join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function listFiles(dir, current = dir) {
  const files = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(dir, absolute));
    else files.push(relative(dir, absolute).replaceAll('\\', '/'));
  }
  return files.sort();
}

test.after(() => rmSync(ROOT, { recursive: true, force: true }));

test('canonical manifest has unique paths and required/optional metadata', () => {
  const entries = getScaffoldFileEntries('sample-app');
  const paths = entries.map((entry) => entry.path);

  assert.equal(paths.length, new Set(paths).size);
  assert.equal(paths.filter((path) => path === 'COMPLETION_LOG.md').length, 1);
  assert.equal(paths.includes('context/roadmap.md'), false);
  assert.equal(paths.includes('context/handoff-default.md'), false);
  assert.equal(paths.includes('context/sample-app-reference.md'), false);

  for (const entry of entries) {
    assert.equal(typeof entry.reason, 'string');
    assert.equal(entry.defaultIncluded, !FLOW_FILES.includes(entry.path));
    assert.equal(entry.required, REQUIRED.has(entry.path));
    if (FLOW_FILES.includes(entry.path)) assert.equal(typeof entry.consequence, 'string');
  }
});

test('user-flow entries are optional, default-off, and selectable together', () => {
  const entries = getScaffoldFileEntries('sample-app');
  const flowEntries = entries.filter((entry) => FLOW_FILES.includes(entry.path));

  assert.deepEqual(flowEntries.map((entry) => entry.path), FLOW_FILES);
  assert.ok(flowEntries.every((entry) => entry.required === false));
  assert.ok(flowEntries.every((entry) => entry.defaultIncluded === false));

  const defaultPlan = buildProjectScaffoldPlan({ projectName: 'Sample App', projectSlug: 'sample-app' });
  assert.ok(FLOW_FILES.every((path) => !defaultPlan.files.some((file) => file.path === path)));

  const selected = buildProjectScaffoldPlan({
    projectName: 'Sample App',
    projectSlug: 'sample-app',
    selectedFiles: FLOW_FILES,
  });
  assert.ok(FLOW_FILES.every((path) => selected.files.some((file) => file.path === path)));
});

test('selected flow templates render a pull-request-only workflow and vendored kit import', () => {
  const plan = buildProjectScaffoldPlan({
    projectName: 'Sample App',
    projectSlug: 'sample-app',
    selectedFiles: FLOW_FILES,
  });
  const workflow = plan.files.find((file) => file.path === '.github/workflows/flow-tests.yml')?.content;
  const example = plan.files.find((file) => file.path === 'tests/e2e/example.e2e.mjs')?.content;

  assert.match(workflow, /^on:\n  pull_request:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s*push:/m);
  assert.doesNotMatch(workflow, /^\s*schedule:/m);
  const jobs = workflow.slice(workflow.indexOf('\njobs:') + 1);
  assert.equal((jobs.match(/^  [a-z][a-z0-9_-]*:\s*$/gm) || []).length, 1);
  assert.match(workflow, /image: pgvector\/pgvector:pg16/);
  assert.match(workflow, /- run: npm ci/);
  assert.match(workflow, /- run: npm run test:e2e/);
  assert.match(example, /from '\.\.\/\.\.\/tools\/twins-kit\/index\.mjs'/);
});

test('selected flow scaffold never overwrites an existing workflow', () => {
  const projectPath = reset('preserve-flow-workflow');
  const workflowPath = join(projectPath, '.github', 'workflows', 'flow-tests.yml');
  const customWorkflow = 'name: Existing workflow\n\non: workflow_dispatch\n';
  mkdirSync(join(projectPath, '.github', 'workflows'), { recursive: true });
  writeFileSync(workflowPath, customWorkflow, 'utf8');

  const result = writeProjectScaffold(projectPath, 'Sample App', 'sample-app', { selectedFiles: FLOW_FILES });

  assert.equal(result.filesWritten.includes('.github/workflows/flow-tests.yml'), false);
  assert.equal(readFileSync(workflowPath, 'utf8'), customWorkflow);
  assert.ok(FLOW_FILES.filter((path) => path !== '.github/workflows/flow-tests.yml').every((path) => result.filesWritten.includes(path)));
});

test('selection validation rejects unknown and duplicate paths and restores required files', () => {
  const requiredOnly = resolveScaffoldSelection('sample-app', []);
  assert.deepEqual(new Set(requiredOnly.map((entry) => entry.path)), REQUIRED);

  const withWorkflow = resolveScaffoldSelection('sample-app', ['context/workflow.md']);
  assert.deepEqual(
    new Set(withWorkflow.map((entry) => entry.path)),
    new Set([...REQUIRED, 'context/workflow.md']),
  );

  assert.throws(
    () => resolveScaffoldSelection('sample-app', ['context/roadmap.md']),
    /Unknown scaffold file path/,
  );
  assert.throws(
    () => resolveScaffoldSelection('sample-app', ['context/workflow.md', 'context/workflow.md']),
    /Duplicate scaffold file path/,
  );
});

test('preview plan and actual created file set match for the same selection', () => {
  const projectPath = reset('selected');
  const selectedFiles = ['context/workflow.md'];
  const plan = buildProjectScaffoldPlan({
    projectName: 'Sample App',
    projectSlug: 'sample-app',
    projectPath,
    selectedFiles,
  });
  const result = writeProjectScaffold(projectPath, 'Sample App', 'sample-app', { selectedFiles });
  const expected = plan.files.map((file) => file.path).sort();

  assert.deepEqual(result.selectedFiles.sort(), expected);
  assert.deepEqual(result.filesWritten.sort(), expected);
  assert.deepEqual(listFiles(projectPath), expected);
  assert.equal(expected.filter((path) => path === 'COMPLETION_LOG.md').length, 1);
  assert.equal(existsSync(join(projectPath, 'context', 'roadmap.md')), false);
  assert.equal(existsSync(join(projectPath, 'context', 'handoff-default.md')), false);
  assert.equal(existsSync(join(projectPath, 'context', 'sample-app-reference-delta.md')), false);
  assert.equal(existsSync(join(projectPath, 'context', 'sample-app-reference.md')), false);

  for (const file of plan.files) {
    assert.equal(readFileSync(join(projectPath, file.path), 'utf8'), file.content);
  }
});

test('default plan includes each recommended file exactly once and an informational handoff row', () => {
  const projectPath = reset('default');
  const plan = buildProjectScaffoldPlan({
    projectName: 'Sample App',
    projectSlug: 'sample-app',
    projectPath,
  });
  const result = writeProjectScaffold(projectPath, 'Sample App', 'sample-app');

  assert.deepEqual(result.filesWritten.sort(), plan.files.map((file) => file.path).sort());
  assert.equal(result.filesWritten.filter((path) => path === 'COMPLETION_LOG.md').length, 1);
  assert.equal(plan.informational.length, 1);
  assert.equal(plan.informational[0].selectable, false);
  assert.match(plan.informational[0].reason, /embedded dynamically/);
  assert.equal(existsSync(join(projectPath, 'context', 'handoff-default.md')), false);
  assert.equal(existsSync(join(projectPath, 'context', 'core', 'sample-app-reference-v1.md')), false);
  assert.ok(existsSync(join(projectPath, 'context', 'core', 'sample-app-reference-delta.md')));
  assert.equal(existsSync(join(projectPath, 'context', 'sample-app-reference-delta.md')), false);
  assert.equal(existsSync(join(projectPath, 'context', 'sample-app-reference.md')), false);
});

test('reference templates describe the corrected registry contract', () => {
  const registry = renderReferenceRegistryTemplate('Sample App', 'sample-app', new Date('2026-07-16T00:00:00.000Z'));
  const delta = renderReferenceDeltaTemplate('Sample App', 'sample-app');

  assert.match(registry, /first curated registry snapshot for this project/i);
  assert.match(registry, /COMPLETION_LOG\.md` index and the full `COMPLETION_LOG\.archive\.md/);
  assert.match(registry, /\*\*Condensed:\*\*/);
  assert.match(delta, /latest highest `context\/core\/sample-app-reference-vN\.md`/);
  assert.match(delta, /Pending-delta count, shipped prompts since reconciliation, and reconciliation age/);
  assert.match(delta, /\*\*Condensed:\*\*/);
  assert.doesNotMatch(delta, /same schema as `orbit-reference-v1\.md`/i);
});

test('legacy CLAUDE reference rule is repointed without deleting the historical reference file', () => {
  const projectPath = reset('legacy-claude-rule');
  mkdirSync(join(projectPath, 'context'), { recursive: true });
  writeFileSync(join(projectPath, 'CLAUDE.md'), `# Sample\n\n## Living Reference Document\n\nWhen a prompt ships a significant new feature or makes a significant change to existing user-facing behavior, append a brief summary to \`context/sample-app-reference.md\` under the relevant section header.\n\nThe summary should cover:\n- What it does\n`, 'utf8');
  writeFileSync(join(projectPath, 'context', 'sample-app-reference.md'), '# Historical reference\n', { encoding: 'utf8', flag: 'w' });
  const result = migrateLegacyClaudeReferenceRule(projectPath, 'sample-app');
  assert.equal(result.updated, true);
  assert.match(readFileSync(join(projectPath, 'CLAUDE.md'), 'utf8'), /context\/core\/sample-app-reference-delta\.md/);
  assert.ok(existsSync(join(projectPath, 'context', 'sample-app-reference.md')));
});

test('Electron, HTTP, and renderer are wired to selected paths instead of client content', () => {
  const electron = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  assert.match(electron, /npw:createProject[\s\S]*\/projects\/create[\s\S]*selectedFiles: opts\?\.selectedFiles/);
  assert.match(settings, /buildProjectScaffoldPlan\(\{ projectName: name, projectSlug: slug, projectPath, selectedFiles \}\)/);
  assert.match(settings, /writeProjectScaffold\(projectDir, cleanName, cleanSlug/);
  assert.doesNotMatch(electron, /seedProjectReferenceDoc/);
  assert.doesNotMatch(settings, /seedProjectReferenceDoc/);
  assert.doesNotMatch(dashboard, /const baseFiles\s*=/);
  assert.doesNotMatch(dashboard, /scaffoldFiles:\s*_npw\.scaffoldFiles/);
  assert.match(dashboard, /selectedFiles:\s*_npwSelectedScaffoldFiles\(\)/);
  assert.match(dashboard, /Restore recommended files/);
  assert.match(dashboard, /Clear optional files/);
  assert.match(dashboard, /Required/);
});

test('orbit_scaffold exposes manifest paths through its existing selected_files argument', () => {
  const server = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');

  assert.match(server, /name: 'orbit_scaffold'[\s\S]*?selected_files:\s*{/);
  assert.match(server, /getMissingScaffoldFiles\(projectPath, projectSlug, selectedFiles\)/);
  assert.match(server, /scaffoldProject\(projectPath, projectName, projectSlug, \{ mode: 'repair', selectedFiles \}\)/);
  assert.equal((server.match(/name: 'orbit_scaffold'/g) || []).length, 1);
});
