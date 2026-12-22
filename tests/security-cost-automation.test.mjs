import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { analyzeCostFiles, compareCostAutomationStates, maximumExecutionsPerRollingDay } from '../src/security/cost-automation.js';
import { scanSecurityIntroductions } from '../src/security/ambient.js';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';

const workflow = body => ({ path: '.github/workflows/ci.yml', text: body });
const analyze = (files, options) => analyzeCostFiles(files, options);

test('cron field matcher enumerates rolling-day frequency and gaps unsupported syntax', () => {
  assert.equal(maximumExecutionsPerRollingDay('*/5 * * * *').maximum, 288);
  assert.equal(maximumExecutionsPerRollingDay('0 */6 * * *').maximum, 4);
  assert.equal(maximumExecutionsPerRollingDay('*/5 * * 2 *').maximum, 288);
  assert.equal(maximumExecutionsPerRollingDay('0,30 9-17/2 * 1-12 1-5').maximum, 10);
  assert.match(maximumExecutionsPerRollingDay('0 0 L * *').gap, /unsupported/);
  assert.match(maximumExecutionsPerRollingDay('${{ inputs.cron }}').gap, /unsupported/);
});

test('workflow policy defaults to automatic allowed and reports manual-only triggers with unreadable YAML gaps', () => {
  const source = workflow('on: [push, workflow_dispatch]\njobs: {}\n');
  assert.equal(analyze([source]).findings.length, 0);
  const manual = analyze([source], { policy: 'manual-only' });
  assert.deepEqual(manual.findings.map(item => item.ruleId), ['cost.workflow.policy']);
  assert.deepEqual(manual.findings[0].details.value, ['push']);
  const gap = analyze([workflow('on: *shared\n')], { policy: 'manual-only' });
  assert.equal(gap.findings.length, 0);
  assert.equal(gap.coverage[0].status, 'gap');
});

test('schedule findings use objective thresholds while safe and dynamic schedules do not become guessed counts', () => {
  const frequent = analyze([workflow("on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs: {}\n")]);
  assert.equal(frequent.findings[0].ruleId, 'cost.schedule.frequency');
  assert.equal(frequent.findings[0].severity, 'urgent');
  const safe = analyze([workflow("on:\n  schedule:\n    - cron: '0 */6 * * *'\njobs: {}\n")]);
  assert.equal(safe.findings.length, 0);
  const gap = analyze([workflow("on:\n  schedule:\n    - cron: '${{ inputs.cron }}'\njobs: {}\n")]);
  assert.equal(gap.findings.length, 0);
  assert.equal(gap.coverage.some(item => item.status === 'gap'), true);
});

test('matrix fan-out applies include and exclude and gaps dynamic conditional or reusable jobs', () => {
  const large = analyze([workflow(`on: push
jobs:
  build:
    strategy:
      matrix:
        os: [linux, windows, mac]
        node: [18, 20, 22, 24, 25, 26, 27]
        exclude:
          - os: mac
            node: 18
        include:
          - os: solaris
            node: 22
`)]);
  assert.equal(large.findings[0].ruleId, 'cost.matrix.fanout');
  assert.equal(large.findings[0].details.value, 21);
  const small = analyze([workflow('on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        os: [linux, windows]\n')]);
  assert.equal(small.findings.length, 0);
  for (const text of [
    "on: push\njobs:\n  test:\n    if: \${{ github.ref }}\n    strategy:\n      matrix:\n        os: [linux, windows]\n",
    "on: push\njobs:\n  test:\n    uses: ./.github/workflows/reuse.yml\n    strategy:\n      matrix:\n        os: [linux, windows]\n",
    "on: push\njobs:\n  test:\n    strategy:\n      matrix: \${{ fromJSON(inputs.matrix) }}\n",
  ]) {
    const result = analyze([workflow(text)]);
    assert.equal(result.findings.length, 0);
    assert.equal(result.coverage.some(item => item.status === 'gap'), true);
  }
});

test('Vercel checks stay repository-scoped and share schedule math', () => {
  const result = analyze([{ path: 'vercel.json', text: JSON.stringify({ crons: [{ path: '/poll', schedule: '*/5 * * * *' }] }) }]);
  assert.deepEqual(result.findings.map(item => item.ruleId).sort(), ['cost.vercel.cron', 'cost.vercel.ignore']);
  assert.match(result.findings.find(item => item.ruleId === 'cost.vercel.ignore').impact, /depending on the linked Vercel project settings/);
  assert.match(result.findings.find(item => item.ruleId === 'cost.vercel.cron').impact, /settings were not inspected/);
  const safe = analyze([{ path: 'vercel.json', text: JSON.stringify({ ignoreCommand: 'git diff --quiet HEAD^ HEAD ./app', crons: [{ path: '/daily', schedule: '0 0 * * *' }] }) }]);
  assert.equal(safe.findings.length, 0);
  const gap = analyze([{ path: 'vercel.json', text: '{ nope' }]);
  assert.equal(gap.findings.length, 0);
  assert.equal(gap.coverage[0].status, 'gap');
});

test('database polling requires a static interval and a proven same-module client call', () => {
  const direct = analyze([{ path: 'poll.mjs', text: "import { PrismaClient } from '@prisma/client';\nconst db=new PrismaClient();\nfunction poll(){ return db.user.findMany(); }\nsetInterval(poll, 60 * 1000);\n" }]);
  assert.equal(direct.findings[0].ruleId, 'cost.database.polling');
  assert.match(direct.findings[0].impact, /likely keeps a serverless database compute awake/);
  const safe = analyze([{ path: 'poll.mjs', text: "import { PrismaClient } from '@prisma/client';\nconst db=new PrismaClient();\nsetInterval(() => db.user.findMany(), 10 * 60 * 1000);\n" }]);
  assert.equal(safe.findings.length, 0);
  const uncertain = analyze([{ path: 'poll.mjs', text: "import { PrismaClient } from '@prisma/client';\nconst db=new PrismaClient();\nsetInterval(() => db.user.findMany(), process.env.POLL_MS);\n" }]);
  assert.equal(uncertain.findings.length, 0);
  assert.equal(uncertain.coverage[0].status, 'gap');
  const unknownGraph = analyze([{ path: 'poll.mjs', text: 'setInterval(loadUsers, 1000);\n' }]);
  assert.equal(unknownGraph.findings.length, 0);
  assert.equal(unknownGraph.coverage[0].status, 'gap');
  const timerLoop = analyze([{ path: 'loop.mjs', text: "import postgres from 'postgres'; const sql=postgres(); function poll(){ sql('select 1'); setTimeout(poll, 1000); } poll();" }]);
  assert.equal(timerLoop.findings[0].ruleId, 'cost.database.polling');
  const cron = analyze([{ path: 'cron.mjs', text: "import cron from 'node-cron'; import {neon} from '@neondatabase/serverless'; const sql=neon('url'); cron.schedule('*/2 * * * *',()=>sql('select 1'));" }]);
  assert.equal(cron.findings[0].ruleId, 'cost.database.polling');
});

test('before and after comparisons report only category introductions or worsenings with commit evidence', () => {
  const cases = [
    {
      before: [workflow('on: workflow_dispatch\njobs: {}\n')], after: [workflow('on: [workflow_dispatch, push]\njobs: {}\n')],
      options: { policy: 'manual-only' }, rule: 'cost.workflow.policy', kind: 'introduction',
    },
    {
      before: [workflow("on:\n  schedule:\n    - cron: '0 */6 * * *'\njobs: {}\n")], after: [workflow("on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs: {}\n")],
      rule: 'cost.schedule.frequency', kind: 'worsening', title: /every 6 hours to every 5 minutes/,
    },
    {
      before: [workflow('on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        x: [1, 2]\n')], after: [workflow('on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        x: [1, 2, 3, 4, 5]\n        y: [a, b, c, d]\n')],
      rule: 'cost.matrix.fanout', kind: 'worsening',
    },
    {
      before: [{ path: 'vercel.json', text: '{"ignoreCommand":"exit 0"}' }], after: [{ path: 'vercel.json', text: '{}' }],
      rule: 'cost.vercel.ignore', kind: 'worsening',
    },
    {
      before: [{ path: 'poll.mjs', text: "import {Pool} from 'pg'; const db=new Pool(); setInterval(()=>db.query('select 1'),600000);" }], after: [{ path: 'poll.mjs', text: "import {Pool} from 'pg'; const db=new Pool(); setInterval(()=>db.query('select 1'),60000);" }],
      rule: 'cost.database.polling', kind: 'worsening',
    },
  ];
  for (const item of cases) {
    const result = compareCostAutomationStates(item.before, item.after, { ...item.options, commit: 'a'.repeat(40), previousCommit: 'b'.repeat(40) });
    assert.equal(result.findings.length, 1, item.rule);
    assert.equal(result.findings[0].ruleId, item.rule);
    assert.equal(result.findings[0].details.changeKind, item.kind);
    assert.equal(result.findings[0].details.file, item.after[0].path);
    assert.equal(result.findings[0].details.commit, 'a'.repeat(40));
    if (item.title) assert.match(result.findings[0].title, item.title);
  }
});

test('an unreadable parent automation state is a gap and never a guessed introduction', () => {
  const result = compareCostAutomationStates([workflow('on: *shared\n')], [workflow('on: push\njobs: {}\n')], { policy: 'manual-only', commit: 'a'.repeat(40), previousCommit: 'b'.repeat(40) });
  assert.equal(result.findings.length, 0);
  assert.equal(result.coverage.some(item => item.status === 'gap' && /parent commit/.test(item.reason)), true);
});

async function gitFixture(initialFiles) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-cost-commit-'));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  git('init'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture');
  for (const [pathname, text] of Object.entries(initialFiles)) { await mkdir(dirname(join(root, pathname)), { recursive: true }); await writeFile(join(root, pathname), text); }
  git('add', '--all'); git('commit', '-m', 'before');
  return { root, git, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('fixture commit adding push to a manual-only workflow creates exactly one introduction', async () => {
  const f = await gitFixture({ '.github/workflows/ci.yml': 'on: workflow_dispatch\njobs: {}\n' });
  try {
    await writeFile(join(f.root, '.github/workflows/ci.yml'), 'on: [workflow_dispatch, push]\njobs: {}\n'); f.git('add', '--all'); f.git('commit', '-m', 'after');
    const commit = f.git('rev-parse', 'HEAD').trim();
    const result = await scanSecurityIntroductions({ root: f.root, commit, costPolicy: 'manual-only' });
    assert.equal(result.findings.filter(item => item.domain === 'cost').length, 1);
    assert.equal(result.findings.find(item => item.domain === 'cost').details.changeKind, 'introduction');
  } finally { await f.cleanup(); }
});

test('fixture commit changing six-hour cron to five-minute cron reports one named worsening', async () => {
  const pathname = '.github/workflows/ci.yml';
  const f = await gitFixture({ [pathname]: "on:\n  schedule:\n    - cron: '0 */6 * * *'\njobs: {}\n" });
  try {
    await writeFile(join(f.root, pathname), "on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs: {}\n"); f.git('add', '--all'); f.git('commit', '-m', 'after');
    const result = await scanSecurityIntroductions({ root: f.root, commit: f.git('rev-parse', 'HEAD').trim() });
    const cost = result.findings.filter(item => item.domain === 'cost');
    assert.equal(cost.length, 1);
    assert.match(cost[0].title, /every 6 hours to every 5 minutes/);
  } finally { await f.cleanup(); }
});

test('fixture commits that edit unrelated files or remove automation create no cost finding', async () => {
  const pathname = '.github/workflows/ci.yml';
  const f = await gitFixture({ [pathname]: "on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs: {}\n", 'README.md': 'before\n' });
  try {
    await writeFile(join(f.root, 'README.md'), 'after\n'); f.git('add', '--all'); f.git('commit', '-m', 'unrelated');
    let result = await scanSecurityIntroductions({ root: f.root, commit: f.git('rev-parse', 'HEAD').trim() });
    assert.equal(result.findings.filter(item => item.domain === 'cost').length, 0);
    f.git('rm', pathname); f.git('commit', '-m', 'remove');
    result = await scanSecurityIntroductions({ root: f.root, commit: f.git('rev-parse', 'HEAD').trim() });
    assert.equal(result.findings.filter(item => item.domain === 'cost').length, 0);
  } finally { await f.cleanup(); }
});

test('cost domain is excluded from Security summary plans trends clean results and fix previews', async () => {
  const db = new Database(':memory:'); let id = 0;
  const store = createSecurityStore(db, { now: () => '2026-09-15T00:00:00.000Z', idFactory: () => `id-${++id}` });
  try {
    const run = store.createRun({ projects: ['app'], kind: 'full', trigger: 'recurring' });
    const base = { type: 'code', severity: 'important', path: 'src/app.js', occurrences: [{ path: 'src/app.js', line: 1, evidence: 'evidence' }] };
    store.reconcileProjectResult(run.id, 'app', { status: 'completed', coverage: [{ scanner: 'sast', path: 'src/app.js', status: 'scanned' }, { scanner: 'cost', path: 'src/poll.js', status: 'gap', reason: 'dynamic interval' }], findings: [
      { ...base, ruleId: 'code.eval', container: 'fn:app', title: 'Security issue', impact: 'Security impact' },
      { ...base, domain: 'cost', scanner: 'cost', type: 'config', ruleId: 'cost.database.polling', container: 'poll:1', path: 'src/poll.js', title: 'Database checked every minute', impact: 'likely keeps compute awake', details: { value: 60000 } },
    ] });
    const service = createSecurityService({ store, scanProject: async () => ({}), scanCostProject: async () => ({}), resolveProject: async () => ({ path: '.' }), getProjects: () => ({ app: { name: 'App' } }) });
    const dashboard = await service.dashboard();
    assert.deepEqual(dashboard.summary, { urgent: 0, important: 1, smaller: 0 });
    assert.equal(dashboard.findings.length, 1);
    assert.equal(dashboard.costAutomation.findings.length, 1);
    assert.equal(dashboard.costAutomation.findings[0].checklist, null);
    const results = service.runResults(run.id);
    assert.equal(results.findings.length, 1);
    assert.equal(results.costFindings.length, 1);
    assert.equal(results.coverage.some(item => item.scanner === 'cost'), false);
    assert.equal(results.run.status, 'partial', 'missing Security scanners remain visible independently of cost coverage');
    const plan = service.createPlan({ runId: run.id });
    assert.equal(plan.phases.flatMap(phase => phase.steps).length, 1);
    const trends = service.trends();
    assert.equal(trends.series[0].metrics.unresolved, 1);
    assert.equal(trends.series[0].points[0].coverage.some(item => item.scanner === 'cost'), false);
    const costId = dashboard.costAutomation.findings[0].id;
    await assert.rejects(service.fixes.preview(costId), error => error.code === 'cost_finding_no_fix');
    const rescan = store.createRun({ projects: ['app'], kind: 'full' });
    store.reconcileProjectResult(rescan.id, 'app', { status: 'completed', coverage: [{ scanner: 'sast', path: 'src/app.js', status: 'scanned' }, { scanner: 'cost', path: '.', status: 'scanned' }], findings: [
      { ...base, ruleId: 'code.eval', container: 'fn:app', title: 'Security issue', impact: 'Security impact' },
    ] });
    assert.equal(store.getFinding(costId).state, 'verified-resolved', 'a complete full cost scan resolves removed automation independently');
    await service.dispose();
  } finally { db.close(); }
});

test('cost policy and halt preference persist with safe defaults', () => {
  const db = new Database(':memory:');
  try {
    const store = createSecurityStore(db);
    assert.deepEqual(store.getPreferences(), { haltOnSecretIntroduction: false, haltOnCostAutomationIntroduction: false });
    assert.deepEqual(store.getCostPolicy('app'), { automationPolicy: 'automatic', thresholds: {} });
    store.updatePreferences({ haltOnCostAutomationIntroduction: true });
    store.updateCostPolicy('app', { automationPolicy: 'manual-only', thresholds: { matrixFanout: 30 } });
    const reopened = createSecurityStore(db);
    assert.equal(reopened.getPreferences().haltOnCostAutomationIntroduction, true);
    assert.deepEqual(reopened.getCostPolicy('app'), { automationPolicy: 'manual-only', thresholds: { matrixFanout: 30 } });
  } finally { db.close(); }
});

test('additive finding migration backfills existing rows to the security domain', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE security_findings (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, fleet_id TEXT NOT NULL, type TEXT NOT NULL,
      rule_id TEXT NOT NULL, container TEXT NOT NULL, scanner TEXT, path TEXT, title TEXT, impact TEXT,
      severity TEXT NOT NULL, remediation_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(project_id, type, rule_id, container)
    );
    INSERT INTO security_findings VALUES ('old','app','fleet','code','rule','container','sast','src/a.js','title','impact','important',NULL,'created','updated');`);
    createSecurityStore(db);
    assert.equal(db.prepare("SELECT domain FROM security_findings WHERE id='old'").get().domain, 'security');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('security_findings') WHERE name='details_json'").get().n, 1);
  } finally { db.close(); }
});

test('cost halt defaults off and pauses only shipped-commit introductions or worsenings with a reason', async () => {
  const db = new Database(':memory:'); let id = 0; const pauses = [];
  const store = createSecurityStore(db, { idFactory: () => `id-${++id}` });
  const costFinding = analyze([workflow("on:\n  schedule:\n    - cron: '*/5 * * * *'\njobs: {}\n")]).findings[0];
  const rows = new Map();
  const service = createSecurityService({
    store,
    scanProject: async () => ({ status: 'completed', findings: [], coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] }),
    scanCostProject: async () => ({ findings: [costFinding], coverage: [{ scanner: 'cost', path: costFinding.path, status: 'scanned' }] }),
    scanIntroductions: async ({ commit }) => ({ status: 'completed', introductionsOnly: true, findings: [{ ...costFinding, details: { ...costFinding.details, commit, changeKind: 'introduction' } }], coverage: [{ scanner: 'cost', path: costFinding.path, status: 'scanned' }] }),
    resolveProject: async () => ({ path: process.cwd() }), getProjects: () => ({ app: { name: 'App' } }),
    getQueueRow: async rowId => rows.get(rowId), pauseProject: async (project, reason) => pauses.push({ project, reason }),
  });
  try {
    const full = await service.start({ projects: ['app'] });
    await service.waitForRun(full.id);
    assert.equal(pauses.length, 0, 'a full scan never pauses for pre-existing automation');
    rows.set(1, { project: 'app', verdict: 'shipped', commit_verified_hash: 'a'.repeat(40), metadata: {} });
    await service.handleQueueMutation({ project: 'app', rowIds: [1], changedFields: ['verdict'] });
    assert.equal(pauses.length, 0, 'the preference defaults off');
    service.updatePreferences({ haltOnCostAutomationIntroduction: true });
    rows.set(2, { project: 'app', verdict: 'shipped', commit_verified_hash: 'b'.repeat(40), metadata: {} });
    await service.handleQueueMutation({ project: 'app', rowIds: [2], changedFields: ['commit_verified_hash'] });
    assert.equal(pauses.length, 1);
    assert.equal(pauses[0].project, 'app');
    assert.match(pauses[0].reason.message, /Cost-bearing automation changed in commit bbbbbbb/);
    await service.handleQueueMutation({ project: 'app', rowIds: [2], changedFields: ['verdict'] });
    const costNotices = store.listSecurityNotifications({ limit: 100 }).filter(item => item.message.startsWith('Cost and automation:'));
    assert.equal(costNotices.length, 2, 'each introducing commit has one project/fingerprint/commit notification');
  } finally { await service.dispose(); db.close(); }
});
