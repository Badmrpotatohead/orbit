import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(import.meta.dirname, '..');

const productionFiles = [
  'src/server.js',
  'src/modules/pipeline.js',
  'src/dashboard.html',
  'src/dashboard.css',
  'src/config.js',
  'src/api-usage-recorder.js',
  'src/tunnel-http-policy.js',
  'src/routes/settings.js',
  'src/paths.js',
  'src/sweep-convergence.js',
];

const retiredPatterns = [
  ['/milestone-cards', /\/milestone-cards/],
  ['/milestone-cards/dismiss', /\/milestone-cards\/dismiss/],
  ['milestone_feed', /\bmilestone_feed\b/],
  ['flashMilestoneCards', /\bflashMilestoneCards\b/],
  ['apolloMilestoneCards', /\bapolloMilestoneCards\b/],
  ['_rpMilestoneCards', /\b_rpMilestoneCards\b/],
  ['rpDismissMilestoneCard', /\brpDismissMilestoneCard\b/],
  ['rp-milestone-card', /\brp-milestone-card\b/],
  ['rp-milestone-container', /\brp-milestone-container\b/],
  ['motivational milestone SSE event', /['"]milestone-card['"]/],
  ['config.milestoneCards', /\bconfig\.milestoneCards\b/],
];

test('retired milestone feed production surfaces cannot return', () => {
  const violations = [];
  for (const relativePath of productionFiles) {
    const source = readFileSync(join(root, relativePath), 'utf8');
    for (const [label, pattern] of retiredPatterns) {
      if (pattern.test(source)) violations.push(`${relativePath}: ${label}`);
    }
  }
  assert.deepEqual(violations, []);

  for (const retiredScript of ['check-config.mjs', 'trigger-dismiss.mjs', 'repro-dismiss.mjs']) {
    assert.equal(existsSync(join(root, retiredScript)), false, `${retiredScript} must remain deleted`);
  }

  const convergenceSource = readFileSync(join(root, 'src/sweep-convergence.js'), 'utf8');
  assert.match(convergenceSource, /type: 'sweep-convergence-alert'/);
  assert.doesNotMatch(convergenceSource, /Date\.now\(\).*sweep-convergence-alert/);
  assert.doesNotMatch(convergenceSource, /random.*sweep-convergence-alert/i);
});

function runConfigBoot(configDir) {
  const configModuleUrl = pathToFileURL(join(root, 'src/config.js')).href;
  const script = `
    const { loadConfig } = await import(${JSON.stringify(configModuleUrl)});
    const first = loadConfig();
    const reloaded = loadConfig();
    const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
    console.log(JSON.stringify({
      first,
      reloaded,
      retired: {
        rootCards: own(reloaded, 'milestoneCards'),
        rootMetadata: own(reloaded, 'milestoneMetadata'),
        rootDismissed: own(reloaded, 'dismissedMilestoneCards'),
        apolloSetting: own(reloaded.settings, 'apolloMilestoneCards'),
        flashSetting: own(reloaded.settings, 'flashMilestoneCards'),
        flashRoot: own(reloaded, 'flashMilestoneCards'),
      },
    }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env: { ...process.env, ORBIT_CONFIG_DIR: configDir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.trim().split(/\r?\n/).at(-1);
  return JSON.parse(line);
}

test('legacy April cards are purged on boot and cannot return after reload or restart', () => {
  const tempRoot = mkdtempSync(join(root, '.tmp-milestone-retirement-'));
  const projectsRoot = join(tempRoot, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  const configPath = join(tempRoot, 'config.json');
  const dismissedPath = join(tempRoot, 'milestone-cards-dismissed.json');
  const legacyCards = [
    { id: 'april-1', text: 'Boom! 10 prompts for HereForIt this session...' },
    { id: 'april-2', text: 'Hell yeah, 69 total prompts today...' },
    { id: 'april-3', text: 'Damn, 89 total prompts today is fantastic...' },
  ];
  writeFileSync(configPath, JSON.stringify({
    port: 4853,
    projectsRoot,
    projects: {},
    milestoneCards: legacyCards,
    milestoneMetadata: { daily_count: 1 },
    dismissedMilestoneCards: ['april-1'],
    flashMilestoneCards: legacyCards,
    flash: { milestoneCards: legacyCards, useOwnKey: true },
    apollo: { milestoneCards: legacyCards, keep: true },
    settings: {
      apolloMilestoneCards: true,
      flashMilestoneCards: true,
      dailySummaryAutoEnabled: true,
    },
    onboarding: { milestones: { completed: true } },
    dailySum: { milestones: ['keep-daily-summary-data'] },
    roadmap: { milestones: ['keep-roadmap-data'] },
  }, null, 2));
  writeFileSync(dismissedPath, JSON.stringify(['april-1']));

  try {
    const initialBoot = runConfigBoot(tempRoot);
    assert.deepEqual(initialBoot.retired, {
      rootCards: false,
      rootMetadata: false,
      rootDismissed: false,
      apolloSetting: false,
      flashSetting: false,
      flashRoot: false,
    });
    assert.equal(existsSync(dismissedPath), false);
    assert.deepEqual(initialBoot.reloaded.onboarding.milestones, { completed: true });
    assert.deepEqual(initialBoot.reloaded.dailySum.milestones, ['keep-daily-summary-data']);
    assert.deepEqual(initialBoot.reloaded.roadmap.milestones, ['keep-roadmap-data']);
    assert.equal(initialBoot.reloaded.settings.dailySummaryAutoEnabled, true);

    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(Object.hasOwn(persisted, 'milestoneCards'), false);
    assert.equal(Object.hasOwn(persisted, 'milestoneMetadata'), false);
    assert.equal(Object.hasOwn(persisted, 'dismissedMilestoneCards'), false);
    assert.equal(Object.hasOwn(persisted.settings, 'apolloMilestoneCards'), false);
    assert.equal(Object.hasOwn(persisted.settings, 'flashMilestoneCards'), false);

    const restarted = runConfigBoot(tempRoot);
    assert.deepEqual(restarted.retired, initialBoot.retired);
    assert.equal(existsSync(dismissedPath), false);
  } finally {
    const resolved = join(root, tempRoot.slice(root.length + 1));
    assert.equal(resolved.startsWith(`${root}\\`), true);
    rmSync(resolved, { recursive: true, force: true });
  }
});

test('pipeline refresh, force refresh, SSE reconnect, and settings reload have no retired restore path', () => {
  const pipeline = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
  const dashboard = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
  assert.match(pipeline, /safeFetch\('\/api\/sweep-convergence\/alerts'\)/);
  assert.match(pipeline, /rp-convergence-alert/);
  assert.doesNotMatch(pipeline, /\/milestone-cards/);
  assert.doesNotMatch(dashboard, /_sseRouter\.on\(['"]milestone-card['"]/);
  assert.match(dashboard, /_sseRouter\.on\('sweep-convergence-alert'/);
});
