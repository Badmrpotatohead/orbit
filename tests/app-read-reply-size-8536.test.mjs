// #8536 — app-read replies and orbit_setup_status stay under the MCP
// transport limit, measured exactly as the transport measures it (the length
// of the pretty-printed text item), and say how to read whatever they left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { APP_READ_TOOL_NAMES, createAppReadToolCategory } from '../src/mcp-tools/app-read.js';
import { RESPONSE_BUDGET_CHARS, TRANSPORT_LIMIT_CHARS } from '../src/mcp-tools/app-read-workspace.js';
import { createSetupStatusToolCategory } from '../src/mcp-tools/setup-status.js';
import { collectSetupStatus } from '../src/setup-status.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';

const root = process.cwd();
const TARGET = Math.floor(TRANSPORT_LIMIT_CHARS * 0.8);

// Credential-looking fixture strings are built at runtime from parts.
const OPERATOR = { options: { authorization: { authority: 'operator', credentialKind: ['local', 'operator', 'token'].join('-') } } };
const SECRETS = [
  ['sk', 'ant', 'api03', 'FAKEVALUEFORSIZETEST1234567890'].join('-'),
  ['ghp', 'FAKEGITHUBVALUE1234567890abcdefXY'].join('_'),
  ['very', 'private', 'pass', 'phrase'].join('-'),
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJlZmFrZQ'].join('.'),
  ['AIza', 'SyFAKEGOOGLEVALUE_1234567890abcdef'].join(''),
  ['https://user', 'pw@hooks.example.test/x'].join(':'),
];
const TOKEN_KEY = ['api', 'Key'].join('');
const PASS_KEY = ['pass', 'word'].join('');

// What the transport measures: content[0].text.length (src/mcp-server.js).
const transportChars = (res) => String(res.content[0].text).length;
const parse = (res) => JSON.parse(res.content[0].text);

function assertFits(res, label) {
  const chars = transportChars(res);
  assert.ok(chars <= TARGET, `${label}: ${chars} chars is over the ${TARGET}-char target`);
  assert.equal(JSON.stringify(parse(res)).includes('response_exceeded_transport_limit'), false, `${label}: transport marker`);
  return chars;
}

test('#8536 the reply budget is 80% of the transport limit in src/mcp-server.js', () => {
  const server = readFileSync(join(root, 'src', 'mcp-server.js'), 'utf8');
  const limit = Number(server.match(/const MAX_TOOL_RESULT_CHARS = (\d+);/)[1]);
  assert.equal(TRANSPORT_LIMIT_CHARS, limit);
  assert.equal(RESPONSE_BUDGET_CHARS, TARGET);
});

// ── orbit_settings_get ────────────────────────────────────────────────────
function bigSettingsRead() {
  const projects = {};
  for (let i = 0; i < 60; i += 1) {
    projects[`project-${i}`] = {
      path: `C:\\Sivants Projects\\project-${i}\\a\\long\\nested\\folder`,
      display_name: `Project ${i}`,
      autoMerge: i % 2 === 0,
      agentReview: { enabled: true, models: ['opus', 'sonnet'], maxRounds: 3, notes: 'x'.repeat(200) },
      deploy: { provider: 'vercel', team: 'team-x', [TOKEN_KEY]: SECRETS[i % SECRETS.length] },
      env: { DATABASE_URL: SECRETS[5], PUBLIC_URL: `https://p${i}.example.test` },
    };
  }
  const settings = {
    theme: 'dark',
    maxTokens: 8000,
    _hasSivantsJwt: true,
    anthropicApiKey: SECRETS[0],
    notes: SECRETS[3],
    smtp: { host: 'mail.example.test', [PASS_KEY]: SECRETS[2] },
    projects,
    harnesses: Array.from({ length: 30 }, (_, i) => ({ id: `h${i}`, label: `Harness ${i}`, args: ['--flag', SECRETS[1]], description: 'd'.repeat(150) })),
    notifications: { slack: { webhookUrl: SECRETS[5], channel: '#orbit' }, discord: { channel: 'x' } },
  };
  for (let i = 0; i < 120; i += 1) settings[`flag${i}`] = i % 3 === 0;
  const modelTiers = { tiers: { high: 'opus', low: 'haiku' }, catalog: Array.from({ length: 40 }, (_, i) => ({ id: `model-${i}`, note: 'n'.repeat(80) })) };
  return { settings, modelTiers };
}

test('#8536 orbit_settings_get: a real-size config returns a capped overview, sections read the rest, redaction holds', async () => {
  const read = bigSettingsRead();
  const fullChars = JSON.stringify({ settings: read.settings, modelTiers: read.modelTiers }, null, 2).length;
  assert.ok(fullChars > 50_000, `fixture is realistic (${fullChars})`);
  const category = createAppReadToolCategory({ sources: { readSettings: () => bigSettingsRead() } });

  const overviewRes = await category.execute('orbit_settings_get', {}, OPERATOR);
  assertFits(overviewRes, 'settings overview');
  const overview = parse(overviewRes);
  assert.equal(overview.view, 'overview');
  assert.match(overview.howToGetTheRest, /section/);
  assert.equal(overview.values.theme, 'dark');
  assert.deepEqual(overview.values.anthropicApiKey, { redacted: true, present: true });
  const names = overview.sections.map((s) => s.name);
  for (const name of ['projects', 'harnesses', 'smtp', 'notifications', 'modelTiers']) assert.ok(names.includes(name), name);

  // Every section, and a dotted path, reads in full (or capped with leftOut), never the transport marker, never a secret.
  const reads = [...names, ...(overview.moreValues?.names || []), 'projects.project-7', 'projects.project-7.deploy', 'modelTiers.tiers'];
  for (const section of reads) {
    const res = await category.execute('orbit_settings_get', { section }, OPERATOR);
    assertFits(res, `section ${section}`);
    const text = res.content[0].text;
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, `secret in section ${section}`);
    const body = parse(res);
    assert.equal(body.ok, true, section);
    assert.equal(body.view, 'section');
    if (body.leftOut) for (const item of body.leftOut) assert.match(item.howToGet, /section|budget/);
  }
  const project = parse(await category.execute('orbit_settings_get', { section: 'projects.project-7' }, OPERATOR));
  assert.equal(project.value.display_name, 'Project 7');
  assert.deepEqual(project.value.deploy[TOKEN_KEY], { redacted: true, present: true });
  const projects = parse(await category.execute('orbit_settings_get', { section: 'projects' }, OPERATOR));
  assert.ok(projects.leftOut?.length > 0, 'the projects section is too large and says what it cut');
  const missing = await category.execute('orbit_settings_get', { section: 'nope.nothing' }, OPERATOR);
  assert.equal(parse(missing).code, 'section_not_found');
});

// ── orbit_usage_quota ─────────────────────────────────────────────────────
function bigQuota() {
  const models = Array.from({ length: 25 }, (_, i) => ({ id: `gemini-model-${i}`, usedPct: i, resetsAt: '2026-11-16T00:00:00Z', label: `Model ${i} with a longish label` }));
  return {
    claude: { status: 'ok', fiveHour: { usedPct: 40, resetsAt: 1 }, sevenDay: { usedPct: 12, resetsAt: 2 }, lastUpdated: 1, probeStatus: { lastFailureReason: 'r'.repeat(400) }, session: { orgs: Array.from({ length: 10 }, (_, i) => ({ id: `org-${i}`, name: `Org ${i}` })) } },
    codex: { status: 'ok', usedPct: 10, sessionToken: ['tok', 'ABCDEFGHIJKLMNOPQRSTUV'].join('_') },
    antigravity: { status: 'ok', models, history: Array.from({ length: 60 }, (_, i) => ({ at: i, usedPct: i })) },
    grok: { status: 'not_configured' },
  };
}

function bigApiUsage() {
  const row = (i) => ({ call_type: `call-type-${i}`, provider: 'anthropic', calls: i, prompt_tokens: i * 100, completion_tokens: i * 10, estimated_cost_usd: i / 10 });
  return {
    ok: true, provider: 'all', days: 1, totals: { calls: 300, total_tokens: 99999 },
    by_call_type: Array.from({ length: 60 }, (_, i) => row(i)),
    byType: Array.from({ length: 60 }, (_, i) => row(i)),
    byProvider: [row(1), row(2)],
    daily: Array.from({ length: 24 }, (_, i) => ({ date: `2026-11-${i}`, calls: i, cost: i })),
    range: '1d',
  };
}

test('#8536 orbit_usage_quota: compact summary by default, detail views capped and complete about cuts', async () => {
  const category = createAppReadToolCategory({
    sources: { readDevMode: () => true, readApiPricing: () => ({}) },
    readQuota: () => bigQuota(),
    readApiUsage: async () => bigApiUsage(),
  });
  const oldChars = JSON.stringify({ quota: bigQuota(), apiUsage: bigApiUsage() }, null, 2).length;
  assert.ok(oldChars > 15_000, `fixture is realistic (${oldChars})`);

  const summary = parse(await category.execute('orbit_usage_quota', { days: 1 }, OPERATOR));
  assertFits(await category.execute('orbit_usage_quota', { days: 1 }, OPERATOR), 'usage summary');
  assert.equal(summary.view, 'summary');
  assert.equal(summary.quota.claude.fiveHour.usedPct, 40);
  assert.deepEqual(summary.quota.codex.sessionToken, { redacted: true, present: true });
  assert.equal(summary.apiUsage.totals.calls, 300);
  assert.ok(summary.leftOut.some((item) => /detail: "api_usage"/.test(item.howToGet)));
  assert.ok(summary.leftOut.some((item) => /quota_provider: "antigravity"/.test(item.howToGet)));

  const quotaRes = await category.execute('orbit_usage_quota', { detail: 'quota', quota_provider: 'antigravity' }, OPERATOR);
  assertFits(quotaRes, 'usage quota detail');
  const quotaBody = parse(quotaRes);
  // Whatever the cap cut is accounted for item by item.
  for (const list of ['models', 'history']) {
    const kept = quotaBody.quota.antigravity[list].length;
    const cut = (quotaBody.leftOut || []).find((item) => item.path === `quota.antigravity.${list}`);
    const dropped = cut ? Number(cut.what.match(/^(\d+) item/)[1]) : 0;
    assert.equal(kept + dropped, list === 'models' ? 25 : 60, list);
    assert.ok(kept > 0, list);
  }

  const apiRes = await category.execute('orbit_usage_quota', { detail: 'api_usage', days: 1 }, OPERATOR);
  assertFits(apiRes, 'usage api detail');
  const api = parse(apiRes);
  assert.ok(api.apiUsage.by_call_type.length > 5, 'the detailed breakdown carries more than the summary');
  assert.ok(api.leftOut.length > 0, 'and says what it still left out');

  const bad = await category.execute('orbit_usage_quota', { detail: 'quota', quota_provider: 'nobody' }, OPERATOR);
  assert.equal(parse(bad).code, 'quota_provider_not_found');
});

// ── orbit_daily_summary ───────────────────────────────────────────────────
function makeApp() {
  return { get() {}, post() {} };
}

// Shaped like aggregateDailySummaryData's real fleet output: rows named by
// display name with a slug, milestone candidates named by display name with a
// slug-prefixed id.
function fleetAggregate(winKey) {
  const projects = Array.from({ length: 50 }, (_, i) => ({
    name: i === 0 ? 'Orbit' : `Project Number ${i}`,
    slug: i === 0 ? 'orbit' : `project-${i}`,
    count: 50 - i,
    fail: i % 3,
    sparkline: Array.from({ length: 12 }, (_, j) => j),
    hourly: Array.from({ length: 24 }, (_, j) => j % 4),
    nums: Array.from({ length: 10 }, (_, j) => 8000 + j),
    ids: [],
    range: `#${8000 + i} -> #${8100 + i}`,
  }));
  const milestoneCandidates = projects.flatMap((p) => [0, 1, 2].map((j) => ({ id: `${p.slug}:${8000 + j}`, project: p.name, prompt: String(8000 + j), title: `Feature ${j} for ${p.name}`, complexity: 'high', notable: true })));
  return {
    generatedAt: '2026-11-16T12:00:00.000Z', rangeStart: 'a', rangeEnd: 'b', daysAvailable: 1, window: winKey, scope: 'fleet',
    projects, machines: [{ id: 'local', label: 'This PC', count: 900, fail: 10 }],
    totals: { count: 1275, cost: null, hours: 100, success: 97, fail: 49 }, delta: { count: 3, cost: null },
    high30d: 1, high7d: 1, highAllTime: 1, sourceElapsedMs: 3, milestoneCandidates,
  };
}

function dailyCategory() {
  const config = { projects: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [i === 0 ? 'orbit' : `project-${i}`, { display_name: i === 0 ? 'Orbit' : `Project Number ${i}` }])) };
  const mounted = mountDailySummaryRoutes({
    app: makeApp(), config, callSivants: async () => { throw new Error('no model'); }, getCompletionProjectionEntries: async () => [],
    resolveSivantsJwt: () => null, resolveGoogleApiKey: () => null,
    getProjectColor: (slug) => ({ hex: '#123456', name: slug, swatch: { light: '#fff', dark: '#000' } }),
    snapshot: { isSnapshotReady: () => true, getDailySummary: (winKey) => fleetAggregate(winKey) },
    getQueueDb: () => ({ prepare: () => ({ all: () => Array.from({ length: 50 }, (_, i) => ({ project: `project-${i}`, status: 'completed', count: i + 1 })) }) }),
    logFn: () => {},
  });
  return createAppReadToolCategory({
    sources: { readDailySummary: (opts) => mounted.readDailySummary(opts), readLocalDailySummary: (w) => mounted.readLocalDailySummary(w) },
  });
}

test('#8536 orbit_daily_summary fleet: compact paged rows that fit, with paging hints that read the rest', async () => {
  const category = dailyCategory();
  const firstRes = await category.execute('orbit_daily_summary', { window: '24h' }, OPERATOR);
  assertFits(firstRes, 'daily fleet');
  const first = parse(firstRes);
  assert.equal(first.summary.projectRows.total, 50);
  assert.ok(first.summary.projects.length >= 15, `default page holds ${first.summary.projects.length} rows`);
  assert.equal(first.summary.projects[0].color, undefined);
  assert.equal(first.summary.projects[0].sparkline, undefined);
  assert.equal(typeof first.summary.quota, 'string', 'quota snapshot is left out and pointed at orbit_usage_quota');
  assert.ok(first.leftOut.some((item) => /milestone_offset: \d+/.test(item.howToGet)));
  assert.ok(first.leftOut.some((item) => /include_charts: true/.test(item.howToGet)));

  // Following the offset hints reads every row exactly once.
  const slugs = first.summary.projects.map((p) => p.slug);
  let page = first;
  for (let guard = 0; guard < 10; guard += 1) {
    const hint = page.leftOut?.find((item) => item.path === 'summary.projects');
    if (!hint) break;
    const offset = Number(hint.howToGet.match(/offset: (\d+)/)[1]);
    assert.equal(offset, slugs.length);
    const res = await category.execute('orbit_daily_summary', { window: '24h', offset }, OPERATOR);
    assertFits(res, `daily fleet offset ${offset}`);
    page = parse(res);
    slugs.push(...page.summary.projects.map((p) => p.slug));
  }
  assert.equal(slugs.length, 50);
  assert.equal(new Set(slugs).size, 50);
  assert.equal(slugs[1], 'project-1');

  const chartsRes = await category.execute('orbit_daily_summary', { window: '24h', include_charts: true, limit: 100 }, OPERATOR);
  assertFits(chartsRes, 'daily fleet with charts');
  assert.ok(parse(chartsRes).leftOut.length > 0);

  const localRes = await category.execute('orbit_daily_summary', { scope: 'local' }, OPERATOR);
  assertFits(localRes, 'daily local');
  assert.equal(parse(localRes).summary.projects[0].color, undefined);
});

test('#8536 orbit_daily_summary fleet project filter matches the slug against display-named rows', async () => {
  const category = dailyCategory();
  for (const window of ['day', '24h']) {
    const res = await category.execute('orbit_daily_summary', { window, project: 'orbit' }, OPERATOR);
    assertFits(res, `daily fleet project ${window}`);
    const body = parse(res);
    assert.deepEqual(body.summary.projects.map((p) => p.name), ['Orbit'], window);
    assert.equal(body.summary.projects[0].slug, 'orbit');
    assert.equal(body.summary.projects[0].count, 50);
    assert.deepEqual([...new Set(body.summary.milestoneCandidates.map((m) => m.project))], ['Orbit']);
    assert.equal(body.summary.milestoneRows.total, 3);
  }
  const other = parse(await category.execute('orbit_daily_summary', { window: '24h', project: 'project-12' }, OPERATOR));
  assert.deepEqual(other.summary.projects.map((p) => p.slug), ['project-12']);
});

// ── orbit_setup_status ────────────────────────────────────────────────────
function setupEnv() {
  const projects = {};
  const existing = new Set(['/cfg/config.json']);
  for (let i = 0; i < 50; i += 1) {
    const path = `/Users/someone/Sivants Projects/a-fairly-long-project-folder-name-${i}`;
    projects[`project-${i}`] = { path };
    if (i % 12 !== 5) existing.add(path);
    if (i % 12 !== 5 && i % 16 !== 3) existing.add(`${path}/.git`);
  }
  const fetchImpl = async (url) => {
    if (String(url).startsWith('http://127.0.0.1:3030/')) throw new Error('ECONNREFUSED');
    if (String(url).endsWith('/version')) return { status: 200, ok: true, json: async () => ({ running: '2.8536' }) };
    return { status: 401, ok: false, json: async () => ({}) };
  };
  return {
    config: { port: 4853, tokens: [], projects },
    options: {
      fetchImpl,
      homedir: join(root, '.orbit', 'tmp', 'fake-home-8536'),
      readFile: async () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; },
      pathExists: (p) => existing.has(String(p).replace(/\\/g, '/')),
      resolveClis: { claude: async () => '/bin/claude', codex: async () => null, gemini: async () => null },
      readSignedIn: async () => ({ state: 'local-only' }),
      now: () => new Date('2026-11-16T00:00:00Z'),
    },
  };
}

test('#8536 orbit_setup_status keeps every check, lists only problem projects, and pages all of them', async () => {
  const env = setupEnv();
  const category = createSetupStatusToolCategory({
    config: env.config,
    configPath: '/cfg/config.json',
    port: 4853,
    collect: (opts) => collectSetupStatus({ ...opts, ...env.options }),
  });
  const raw = await collectSetupStatus({ loadConfig: () => env.config, configPath: '/cfg/config.json', port: 4853, ...env.options });

  const res = await category.execute('orbit_setup_status', {});
  assertFits(res, 'setup status');
  const body = parse(res);
  assert.deepEqual(body.checks.map((c) => c.id), raw.checks.map((c) => c.id), 'every check is kept');
  const paths = body.checks.find((c) => c.id === 'project-paths');
  assert.equal(paths.projects, undefined);
  const problems = raw.checks.find((c) => c.id === 'project-paths').projects.filter((p) => !p.exists || !p.git);
  assert.ok(problems.length >= 4);
  assert.deepEqual(paths.projectCounts, { total: 50, ok: 50 - problems.length, needAttention: problems.length });
  assert.deepEqual(paths.problemProjects.map((p) => p.slug), problems.map((p) => p.slug));
  assert.ok(body.leftOut.some((item) => /include_projects: true/.test(item.howToGet)));

  const seen = [];
  let offset = 0;
  for (let guard = 0; guard < 20; guard += 1) {
    const pageRes = await category.execute('orbit_setup_status', { include_projects: true, offset });
    assertFits(pageRes, `setup status page ${offset}`);
    const page = parse(pageRes).checks.find((c) => c.id === 'project-paths');
    seen.push(...page.projects.map((p) => p.slug));
    offset += page.projects.length;
    if (offset >= page.projectPage.total) break;
  }
  assert.equal(seen.length, 50);
  assert.equal(new Set(seen).size, 50);
});

test('#8536 orbit_needs_you_list fits a large list and pages the rest with offset', async () => {
  // The #8515/#8518 tools already budget with RESPONSE_BUDGET_CHARS; the
  // #8512 four now do too, on the same measure.
  assert.ok(APP_READ_TOOL_NAMES.includes('orbit_needs_you_list'));
  const needsYou = {
    ok: true, count: 400, countIsComplete: true,
    items: Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, project: `project-${i % 50}`, title: `Needs a decision ${i} `.repeat(4), actions: [{ type: 'dismiss', label: 'Dismiss' }] })),
    referenceItems: [], dismissedItems: [], generatedAt: '2026-11-16T00:00:00Z',
  };
  const category = createAppReadToolCategory({ sources: { readNeedsYou: async () => ({ status: 200, body: needsYou }) } });
  const seen = [];
  let offset = 0;
  for (let guard = 0; guard < 40; guard += 1) {
    const res = await category.execute('orbit_needs_you_list', { offset }, OPERATOR);
    assertFits(res, `needs you offset ${offset}`);
    const body = parse(res);
    assert.equal(body.summary.count, 400);
    seen.push(...body.items.map((item) => item.id));
    const hint = body.leftOut?.find((item) => item.path === 'items');
    if (!hint) break;
    const next = Number(hint.howToGet.match(/offset: (\d+)/)[1]);
    assert.equal(next, offset + body.items.length);
    offset = next;
  }
  assert.equal(seen.length, 400);
  assert.equal(new Set(seen).size, 400);
});
