import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { APP_READ_TOOL_NAMES, createAppReadToolCategory, redactSecrets } from '../src/mcp-tools/app-read.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';
import { latestCachedNarrative, mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { buildModelTiersReadModel, buildSettingsResponseBody } from '../src/routes/settings.js';
import { readApiUsageSummary } from '../src/routes/devtools.js';

const root = process.cwd();
// Fixture strings are assembled at runtime so the credential gate does not
// mistake test placeholders for real credentials.
const OPERATOR_KIND = ['local', 'operator', 'token'].join('-');
const FAKE_BEARER_VALUE = ['abcdefgh', 'ijklmnop'].join('');
const FAKE_BEARER = ['Bearer', FAKE_BEARER_VALUE].join(' ');
const OPERATOR = { options: { authorization: { authority: 'operator', credentialKind: OPERATOR_KIND } } };
const PROJECT_AGENT = (project) => ({
  sessionProjectSlug: project,
  effectiveProjectSlug: project,
  options: { authorization: { authority: 'project-agent', credentialKind: 'project-token', requestedProject: project } },
});

function parse(res) {
  return JSON.parse(res.content[0].text);
}

const SECRETS = [
  'sk-ant-api03-THISISAFAKESECRETVALUE1234567890',
  'ghp_FAKEGITHUBTOKEN1234567890abcdef',
  'super-secret-password-value',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJlZmFrZQ',
  'AIzaSyFAKEGOOGLEKEY_1234567890abcdef',
  'hunter2-webhook-value',
];

function fakeSettingsRead() {
  return {
    settings: {
      theme: 'dark',
      devMode: true,
      _hasSivantsJwt: true,
      maxTokens: 8000,
      anthropicApiKey: SECRETS[0],
      githubToken: SECRETS[1],
      smtp: { host: 'mail.example.test', password: SECRETS[2] },
      sivantsJwt: SECRETS[3],
      // A secret under an innocent key is caught by its shape.
      notes: SECRETS[4],
      mcpServers: {
        hooks: { url: 'https://hooks.example.test/x', env: { SLACK_WEBHOOK_SECRET: SECRETS[5] }, headers: { Authorization: FAKE_BEARER } },
      },
      emptyApiKey: '',
    },
    modelTiers: { tiers: { low: 'claude-haiku', high: 'claude-opus' }, _detectedAgents: ['claude'], _agentReviewDefaults: { projects: ['alpha'] } },
  };
}

test('#8512 all four tools are built-in, read-only, and not writes', () => {
  const builtIn = extractBuiltInMcpToolNames(root);
  for (const name of APP_READ_TOOL_NAMES) {
    assert.ok(builtIn.includes(name), `${name} is a registered tool definition`);
    assert.ok(MCP_READ_TOOL_NAMES.has(name), `${name} is in MCP_READ_TOOL_NAMES`);
    assert.equal(MCP_WRITE_TOOL_NAMES.has(name), false, `${name} is not a write`);
  }
  const server = readFileSync(join(root, 'src', 'mcp-server.js'), 'utf8');
  assert.match(server, /createAppReadToolCategory\(\{ sources: appReadSources \}\)/);
});

test('#8512 orbit_settings_get redacts every seeded secret and keeps ordinary settings', async () => {
  const category = createAppReadToolCategory({ sources: { readSettings: fakeSettingsRead } });
  const res = await category.execute('orbit_settings_get', {}, OPERATOR);
  assert.equal(res.isError, undefined);
  const text = res.content[0].text;
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `secret leaked: ${secret.slice(0, 8)}`);
  assert.equal(text.includes(FAKE_BEARER_VALUE), false, 'bearer header leaked');
  const body = parse(res);
  assert.equal(body.ok, true);
  assert.equal(body.settings.theme, 'dark');
  assert.equal(body.settings._hasSivantsJwt, true);
  assert.equal(body.settings.maxTokens, 8000);
  assert.deepEqual(body.settings.anthropicApiKey, { redacted: true, present: true });
  assert.deepEqual(body.settings.emptyApiKey, { redacted: true, present: false });
  assert.deepEqual(body.settings.smtp.password, { redacted: true, present: true });
  assert.equal(body.settings.smtp.host, 'mail.example.test');
  assert.deepEqual(body.settings.notes, { redacted: true, present: true });
  assert.equal(body.settings.mcpServers.hooks.url, 'https://hooks.example.test/x');
  assert.deepEqual(body.modelTiers.tiers, { low: 'claude-haiku', high: 'claude-opus' });
  assert.ok(body.notIncluded.harnessSignInStatus);
});

test('#8512 redactSecrets does not mutate its input', () => {
  const input = fakeSettingsRead().settings;
  const before = JSON.stringify(input);
  redactSecrets(input);
  assert.equal(JSON.stringify(input), before);
});

test('#8512 settings and usage are operator-only', async () => {
  let reads = 0;
  const category = createAppReadToolCategory({
    sources: { readSettings: () => { reads += 1; return fakeSettingsRead(); } },
    readQuota: () => { reads += 1; return {}; },
  });
  for (const name of ['orbit_settings_get', 'orbit_usage_quota']) {
    const res = await category.execute(name, {}, PROJECT_AGENT('alpha'));
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'operator_required');
  }
  assert.equal(reads, 0);
});

test('#8512 orbit_settings_get calls the settings reader shared with GET /config/settings', () => {
  const settingsSource = readFileSync(join(root, 'src', 'routes', 'settings.js'), 'utf8');
  const routeStart = settingsSource.indexOf("app.get('/config/settings'");
  const route = settingsSource.slice(routeStart, settingsSource.indexOf("app.get('/api/sivants/apollo-settings'", routeStart));
  assert.match(route, /buildSettingsResponseBody\(settings, diskConfig/);
  // The agent reader never saves.
  const readerStart = settingsSource.indexOf('function readSettingsForAgents()');
  const reader = settingsSource.slice(readerStart, settingsSource.indexOf('\n  }\n', readerStart));
  assert.ok(readerStart > 0);
  assert.doesNotMatch(reader, /_saveConfigSafe|_updateConfigSafe|saveConfig\(|setSecret/);
  assert.match(reader, /persistExpiration: false/);
});

test('#8512 buildSettingsResponseBody and buildModelTiersReadModel are pure projections', () => {
  const diskConfig = { modelTiers: { high_ui: 'opus', low: 'haiku' }, projects: { b: {}, a: {} }, claudeAuthMode: 'api_key' };
  const settings = { theme: 'light', apolloPersonality: 'nope' };
  const body = buildSettingsResponseBody(settings, diskConfig, {
    remoteDebugging: { devtoolsRemoteDebugging: false, _devtoolsActivePort: null },
    normalizePromptReviewModel: (m) => m,
    hasReviewKey: false,
  });
  assert.equal(body.theme, 'light');
  assert.equal(body.apolloPersonality, 'casual');
  assert.deepEqual(body.mcpReadExtraFolders, []);
  assert.deepEqual(settings, { theme: 'light', apolloPersonality: 'nope' });
  const tiers = buildModelTiersReadModel(diskConfig);
  assert.deepEqual(tiers.tiers, { high: 'opus', low: 'haiku' });
  assert.deepEqual(tiers._agentReviewDefaults.projects, ['a', 'b']);
});

function needsYouBody() {
  return {
    ok: true,
    count: 3,
    countIsComplete: true,
    items: [
      { id: 'a1', project: 'alpha', title: 'Approve', actions: [{ type: 'dismiss', label: 'Dismiss', endpoint: '/api/needs-you/dismiss' }] },
      { id: 'b1', project: 'beta', title: 'Retry', actions: [{ type: 'retry', label: 'Retry' }] },
      { id: 'w1', project: null, title: 'Operator warning' },
    ],
    referenceItems: [{ id: 'r1', project: 'alpha' }],
    dismissedItems: [],
    metrics: { primaryActionableCount: 3 },
    inspectionErrors: [],
    inspectionPendingProjects: [],
    skippedProjects: [],
    generatedAt: '2026-11-14T00:00:00.000Z',
  };
}

test('#8512 orbit_needs_you_list returns the list and summary through the read-only reader', async () => {
  const calls = [];
  const category = createAppReadToolCategory({
    sources: { readNeedsYou: async (opts) => { calls.push(opts); return { status: 200, body: needsYouBody() }; } },
  });
  const body = parse(await category.execute('orbit_needs_you_list', {}, OPERATOR));
  assert.equal(body.ok, true);
  assert.equal(body.summary.count, 3);
  assert.equal(body.items.length, 3);
  assert.deepEqual(body.items[0].actionLabels, ['Dismiss']);
  assert.equal(JSON.stringify(body).includes('/api/needs-you/dismiss'), false, 'no action endpoints');
  assert.deepEqual(calls, [{ summaryOnly: false }]);

  const summaryOnly = parse(await category.execute('orbit_needs_you_list', { summary_only: true }, OPERATOR));
  assert.equal(summaryOnly.summary.count, 3);
  assert.equal(summaryOnly.items, undefined);
});

test('#8512 a project-scoped session sees only its own Needs You items', async () => {
  const category = createAppReadToolCategory({ sources: { readNeedsYou: async () => ({ status: 200, body: needsYouBody() }) } });
  const body = parse(await category.execute('orbit_needs_you_list', {}, PROJECT_AGENT('alpha')));
  assert.deepEqual(body.items.map((i) => i.id), ['a1']);
  assert.equal(body.count, 1);
  assert.equal(body.summary.count, 1);
  assert.equal(body.metrics, undefined);
  const mismatch = await category.execute('orbit_needs_you_list', { project: 'beta' }, PROJECT_AGENT('alpha'));
  assert.equal(parse(mismatch).code, 'project_scope_mismatch');
});

test('#8512 the Needs You route passes readOnly only from the MCP reader, which skips alarms and the cache', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const handler = server.slice(server.indexOf('const _serveNeedsYouInventory ='), server.indexOf("app.get('/api/needs-you',"));
  assert.match(handler, /Object\.entries\(readOnly \? \{\} : remoteInspection\.remoteStatusByProject\)/);
  assert.match(handler, /if \(readOnly\) return res\.status\(response\.status\)\.json\(response\.body\);/);
  assert.match(server, /_serveNeedsYouInventory\(null, capture, \{ summaryOnly, readOnly: true \}\)/);
  const routes = server.slice(server.indexOf("app.get('/api/needs-you',"), server.indexOf("app.post('/api/needs-you/dismiss'"));
  assert.doesNotMatch(routes, /readOnly/);
});

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
  };
}

function fakeSnapshot() {
  return {
    isSnapshotReady: () => true,
    getDailySummary: (winKey) => ({
      generatedAt: '2026-11-14T12:00:00.000Z',
      projects: [
        { name: 'alpha', count: 4, fail: 1, range: '9a-5p', sparkline: [], hourly: [] },
        { name: 'beta', count: 2, fail: 0, range: '1p-2p', sparkline: [], hourly: [] },
      ],
      totals: { count: 6, fail: 1, success: 86 },
      delta: 0, high30d: 6, high7d: 6, highAllTime: 9, sourceElapsedMs: 1,
      milestoneCandidates: [{ project: 'alpha', title: 'Feature: x' }, { project: 'beta', title: 'Add y' }],
      window: winKey,
    }),
  };
}

test('#8512 orbit_daily_summary reads the summary without any model call', async () => {
  let modelCalls = 0;
  const callSivants = async () => { modelCalls += 1; return {}; };
  const app = makeApp();
  const mounted = mountDailySummaryRoutes({
    app, config: { projects: {} }, callSivants, getCompletionProjectionEntries: async () => [],
    resolveSivantsJwt: () => 'jwt', resolveGoogleApiKey: () => null, getProjectColor: () => null,
    snapshot: fakeSnapshot(), getQueueDb: () => ({ prepare: () => ({ all: () => [{ project: 'alpha', status: 'completed', count: 2 }] }) }),
    logFn: () => {},
  });
  const category = createAppReadToolCategory({
    sources: {
      readDailySummary: (opts) => mounted.readDailySummary(opts),
      readLocalDailySummary: (w) => mounted.readLocalDailySummary(w),
    },
  });
  const fleet = parse(await category.execute('orbit_daily_summary', { window: '7d' }, OPERATOR));
  assert.equal(fleet.ok, true);
  assert.equal(fleet.summary.window, '7d');
  assert.equal(fleet.summary.projects.length, 2);
  assert.equal(fleet.summary.totals.count, 6);
  assert.equal(fleet.narrative.status, 'not_generated');

  const scoped = parse(await category.execute('orbit_daily_summary', {}, PROJECT_AGENT('alpha')));
  assert.deepEqual(scoped.summary.projects.map((p) => p.name), ['alpha']);
  assert.deepEqual(scoped.summary.milestoneCandidates.map((m) => m.project), ['alpha']);
  assert.equal(scoped.summary.totals, undefined);
  assert.equal(scoped.narrative.status, 'omitted');

  const local = parse(await category.execute('orbit_daily_summary', { scope: 'local' }, OPERATOR));
  assert.equal(local.summary.scope, 'local');
  assert.equal(local.summary.totals.count, 2);

  const dated = await category.execute('orbit_daily_summary', { date: '2026-11-01' }, OPERATOR);
  assert.equal(parse(dated).code, 'date_not_supported');

  assert.equal(modelCalls, 0, 'the daily-summary tool never calls a model');
  assert.equal(latestCachedNarrative().status, 'not_generated');
});

test('#8512 orbit_daily_summary does not start a snapshot build while warming', async () => {
  let builds = 0;
  const app = makeApp();
  const mounted = mountDailySummaryRoutes({
    app, config: {}, callSivants: async () => { throw new Error('no model'); }, getCompletionProjectionEntries: async () => [],
    resolveSivantsJwt: () => null, resolveGoogleApiKey: () => null, getProjectColor: () => null,
    snapshot: { isSnapshotReady: () => false, ensureBuilding: () => { builds += 1; return Promise.resolve(); }, getBuildState: () => ({ state: 'building', inFlight: true }) },
    logFn: () => {},
  });
  const read = await mounted.readDailySummary({ window: 'day' });
  assert.equal(read.ok, false);
  assert.equal(read.state, 'building');
  assert.equal(builds, 0);
});

test('#8512 orbit_usage_quota returns cached quota, honours the DevTools gate, and redacts', async () => {
  const usageCalls = [];
  const quota = { claude: { status: 'ok', fiveHour: { used: 40 }, lastUpdated: 1 }, codex: { sessionToken: 'tok_ABCDEFGHIJKLMNOPQRSTUV' } };
  const off = createAppReadToolCategory({
    sources: { readDevMode: () => false },
    readQuota: () => quota,
    readApiUsage: async (opts) => { usageCalls.push(opts); return {}; },
  });
  const offBody = parse(await off.execute('orbit_usage_quota', {}, OPERATOR));
  assert.equal(offBody.quota.claude.fiveHour.used, 40);
  assert.deepEqual(offBody.quota.codex.sessionToken, { redacted: true, present: true });
  assert.equal(offBody.apiUsage.available, false);
  assert.equal(usageCalls.length, 0);

  const on = createAppReadToolCategory({
    sources: { readDevMode: () => true, readApiPricing: () => ({ anthropic: 1 }) },
    readQuota: () => quota,
    readApiUsage: async (opts) => { usageCalls.push(opts); return { totals: { calls: 3 }, range: '7d' }; },
  });
  const onBody = parse(await on.execute('orbit_usage_quota', { days: 7, provider: 'anthropic' }, OPERATOR));
  assert.equal(onBody.apiUsage.totals.calls, 3);
  assert.deepEqual(usageCalls[0], { range: undefined, days: 7, provider: 'anthropic', source: undefined, pricing: { anthropic: 1 } });
});

test('#8512 readApiUsageSummary normalizes the request exactly like the route did', async () => {
  const seen = [];
  const summarize = async (args) => { seen.push(args); return {}; };
  const week = await readApiUsageSummary({ days: '99', provider: 'ANTHROPIC', source: 'byok', pricing: { p: 1 }, summarize });
  assert.equal(week.range, '30d');
  assert.equal(week.source, 'byok');
  assert.equal(seen[0].provider, 'anthropic');
  assert.equal(seen[0].days, 30);
  assert.equal(seen[0].settings, true);
  const hour = await readApiUsageSummary({ range: '1h', provider: 'nope', source: 'other', summarize });
  assert.equal(hour.range, '1h');
  assert.equal(seen[1].provider, null);
  assert.equal(seen[1].source, null);
  assert.equal(seen[1].until - seen[1].since, 60 * 60 * 1000);
});
