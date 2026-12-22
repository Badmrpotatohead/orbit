import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const directory = mkdtempSync(join(tmpdir(), 'orbit-advisor-7963-'));
process.env.ORBIT_CONFIG_DIR = directory;
const configModule = await import('../src/config.js');
const { COORDINATOR_ADVISOR_MODELS, getCoordinatorAdvisorSettingsMetadata, migrateCoordinatorAdvisorSettings, resolveCoordinatorAdvisorConfig, loadConfig, resetConfigCacheForTests } = configModule;
const { applyAdvisorRevision } = await import('../src/coordinator-advisor.js');
test.after(() => rmSync(directory, { recursive: true, force: true }));

test('fresh and invalid settings resolve to the catalog default; every catalog ID is runtime-valid', () => {
  const metadata = getCoordinatorAdvisorSettingsMetadata();
  assert.equal(metadata.defaultModel, 'gpt-6-luna');
  assert.equal(metadata.fallbackModel, 'claude-haiku-5-5');
  assert.equal(metadata.models.find(m => m.id === metadata.fallbackModel).label, 'Claude Haiku 5.5');
  assert.deepEqual(metadata.models.map(option => option.id), [...COORDINATOR_ADVISOR_MODELS]);
  assert.equal(resolveCoordinatorAdvisorConfig({}).model, metadata.defaultModel);
  assert.equal(resolveCoordinatorAdvisorConfig({ settings: { coordinatorAdvisorModel: 'claude-opus-4-8' } }).model, metadata.defaultModel);
  for (const { id } of metadata.models) assert.equal(resolveCoordinatorAdvisorConfig({ settings: { coordinatorAdvisorModel: id } }).model, id);
});

test('ordinary migration preserves every supported explicit choice, including Gemini', () => {
  for (const model of COORDINATOR_ADVISOR_MODELS) {
    const config = { settings: { coordinatorAdvisorModel: model, nodeName: 'ChrisPC' } };
    assert.equal(migrateCoordinatorAdvisorSettings(config), false);
    assert.equal(config.settings.coordinatorAdvisorModel, model);
    assert.equal(config._coordinatorAdvisorGpt6RepairCompleted, undefined);
  }
  const fresh = {};
  assert.equal(migrateCoordinatorAdvisorSettings(fresh), true);
  assert.equal(resolveCoordinatorAdvisorConfig(fresh).model, 'gpt-6-luna');
  assert.equal(migrateCoordinatorAdvisorSettings(fresh), false);
});

test('explicit repair is idempotent and preserves future choices and unrelated settings', () => {
  const config = { settings: { coordinatorAdvisorModel: 'gemini-3.1-flash-lite', coordinatorAdvisorEnabled: false, sentinel: 'keep' } };
  assert.equal(migrateCoordinatorAdvisorSettings(config, { repairIncompleteGpt6Transition: true }), true);
  assert.equal(config.settings.coordinatorAdvisorModel, 'gpt-6-luna');
  assert.equal(config.settings.coordinatorAdvisorEnabled, false);
  assert.equal(config.settings.sentinel, 'keep');
  for (const model of COORDINATOR_ADVISOR_MODELS) {
    config.settings.coordinatorAdvisorModel = model;
    assert.equal(migrateCoordinatorAdvisorSettings(config), false);
    assert.equal(migrateCoordinatorAdvisorSettings(config, { repairIncompleteGpt6Transition: true }), false);
    assert.equal(config.settings.coordinatorAdvisorModel, model);
  }
  const changedBeforeRepair = { settings: { coordinatorAdvisorModel: 'claude-opus-5' } };
  migrateCoordinatorAdvisorSettings(changedBeforeRepair, { repairIncompleteGpt6Transition: true });
  assert.equal(changedBeforeRepair.settings.coordinatorAdvisorModel, 'claude-opus-5');
});

test('existing load/save migration persists the fresh default and preserves a later choice', () => {
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({ projectsRoot: directory, projects: {}, settings: {} }));
  resetConfigCacheForTests();
  assert.equal(loadConfig().settings.coordinatorAdvisorModel, 'gpt-6-luna');
  const persisted = JSON.parse(readFileSync(path));
  assert.equal(persisted.settings.coordinatorAdvisorModel, 'gpt-6-luna');
  persisted.settings.coordinatorAdvisorModel = 'claude-haiku-5-5';
  writeFileSync(path, JSON.stringify(persisted));
  resetConfigCacheForTests();
  assert.equal(loadConfig().settings.coordinatorAdvisorModel, 'claude-haiku-5-5');
});

test('repair command requires authorization and the exact installation; repeated repair preserves a supported Haiku choice', () => {
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({ projectsRoot: directory, projects: {}, settings: { nodeName: 'FixturePC', coordinatorAdvisorModel: 'gemini-3.1-flash-lite', sentinel: 'keep' } }));
  const script = new URL('../scripts/repair-coordinator-advisor-7963.mjs', import.meta.url);
  const invoke = args => spawnSync(process.execPath, [fileURLToPath(script), ...args], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  assert.notEqual(invoke(['--config-dir', directory, '--expected-node-name', 'FixturePC']).status, 0);
  assert.notEqual(invoke(['--config-dir', directory, '--expected-node-name', 'OtherPC', '--repair-incomplete-gpt6-transition']).status, 0);
  assert.equal(JSON.parse(readFileSync(path)).settings.coordinatorAdvisorModel, 'gemini-3.1-flash-lite');
  const args = ['--config-dir', directory, '--expected-node-name', 'FixturePC', '--repair-incomplete-gpt6-transition'];
  const repaired = invoke(args);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(JSON.parse(readFileSync(path)).settings.coordinatorAdvisorModel, 'gpt-6-luna');
  const persisted = JSON.parse(readFileSync(path));
  persisted.settings.coordinatorAdvisorModel = 'claude-haiku-5-5';
  writeFileSync(path, JSON.stringify(persisted));
  assert.equal(invoke(args).status, 0);
  resetConfigCacheForTests();
  assert.equal(loadConfig().settings.coordinatorAdvisorModel, 'claude-haiku-5-5');
  assert.equal(loadConfig().settings.sentinel, 'keep');
});

test('Settings renders the runtime catalog/default and supported explicit choices without a second catalog', () => {
  const dom = new JSDOM('<body></body>', { url: 'http://localhost/' });
  const context = vm.createContext({ document: dom.window.document, localStorage: dom.window.localStorage, setTimeout: () => 0, _st2Row: (_label, desc, html) => `<div>${desc}${html}</div>` });
  context.window = context;
  vm.runInContext(readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8'), context);
  for (const model of [undefined, ...COORDINATOR_ADVISOR_MODELS]) {
    dom.window.document.body.innerHTML = context._settingsCoordinatorAdvisorModelRow({ _coordinatorAdvisor: getCoordinatorAdvisorSettingsMetadata(), coordinatorAdvisorModel: model });
    const select = dom.window.document.querySelector('select');
    assert.deepEqual([...select.options].map(option => option.value), [...COORDINATOR_ADVISOR_MODELS]);
    assert.equal(select.value, model || 'gpt-6-luna');
    assert.match(select.options[0].textContent, /GPT-6 Luna.*default/);
    assert.doesNotMatch(dom.window.document.body.textContent, /Opus 4\.8|DeepSeek V4 Pro \(default\)/);
  }
  dom.window.document.body.innerHTML = context._settingsCoordinatorAdvisorModelRow({});
  assert.equal(dom.window.document.querySelector('select').disabled, true);
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /_settingsCoordinatorAdvisorModelRow\(s\)/);
  const routes = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  assert.match(routes, /responseSettings\._coordinatorAdvisor = getCoordinatorAdvisorSettingsMetadata\(\)/);
  assert.equal((routes.match(/delete updates\._coordinatorAdvisor;/g) || []).length, 2);
});

test('advisor revision is stored from the calling agent with no model call', () => {
  const plan = { shared_context: 'context', subtasks: [{ title: 'A', prompt: 'Review A', phase: 1, complexity: 'low' }] };
  const revision = { shared_context: 'better', subtasks: [{ title: 'A2', prompt: 'Review A properly', phase: 1, complexity: 'medium' }], summary: ' tightened ', changes: ['renamed', 7] };
  const applied = applyAdvisorRevision({ revision, rawPlan: plan, maxSubtasks: 5, diskConfig: {} });
  assert.equal(applied.applied, true);
  assert.equal(applied.model, 'calling-agent');
  assert.equal(applied.costUSD, 0);
  assert.equal(applied.summary, 'tightened');
  assert.deepEqual(applied.changes, ['renamed']);
  assert.equal(applied.revised.subtasks[0].title, 'A2');
  assert.deepEqual(applyAdvisorRevision({ revision, rawPlan: plan, maxSubtasks: 5, diskConfig: { settings: { coordinatorAdvisorEnabled: false } } }), { skipped: true });
  assert.deepEqual(applyAdvisorRevision({ revision: undefined, rawPlan: plan, maxSubtasks: 5, diskConfig: {} }), { skipped: true });
  assert.equal(applyAdvisorRevision({ revision: { subtasks: [] }, rawPlan: plan, maxSubtasks: 5, diskConfig: {} }).applied, false);
});
