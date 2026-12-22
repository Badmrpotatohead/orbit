import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import { parseWorkflowYaml, replayMigrations, scanConfig, secretShapedValue, splitSqlStatements } from '../src/security/config-checks.js';
import { scanProject } from '../src/security/scanners.js';

async function fixture(files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-config-'));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, relativePath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
async function gitFixture(files = {}) {
  const created = await fixture(files);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: created.root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return { ...created, git };
}
const npmRunner = () => async ({ command, args }) => {
  if (command === 'semgrep' && args[0] === '--version') return { code: 1, stdout: '', stderr: 'missing' };
  return { code: 1, stdout: '', stderr: '' };
};
async function run(files, options = {}) {
  const created = await fixture(files);
  try {
    return await scanConfig({ root: created.root, trackedPaths: new Set(Object.keys(files)), ...options });
  } finally { await created.cleanup(); }
}
const ruleIds = (result) => result.findings.map((finding) => finding.ruleId).sort();
const coverageFor = (result, path) => result.coverage.find((entry) => entry.path === path);

// -- Supabase migrations -------------------------------------------------------

test('a public table left without row level security is urgent', async () => {
  const result = await run({
    'supabase/migrations/20260101000000_init.sql': 'create table public.notes (id uuid primary key, body text);\n',
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.supabase.rls-disabled');
  assert.ok(finding);
  assert.equal(finding.severity, 'urgent');
  assert.equal(finding.scanner, 'config');
  assert.equal(finding.type, 'config');
  assert.equal(finding.container, 'supabase::public.notes');
  assert.equal(coverageFor(result, 'table:public.notes').status, 'scanned');
});

test('a later migration that enables row level security makes the project safe', async () => {
  const result = await run({
    'supabase/migrations/20260101000000_init.sql': 'create table public.notes (id uuid primary key);\n',
    'supabase/migrations/20260102000000_secure.sql': 'alter table public.notes enable row level security;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  const record = coverageFor(result, 'table:public.notes');
  assert.equal(record.status, 'scanned');
  assert.equal(record.metadata.rowLevelSecurity, true);
});

test('row level security disabled again by a later migration is reported', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\n',
    'supabase/migrations/2_relax.sql': 'alter table public.notes disable row level security;\n',
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.supabase.rls-disabled');
  assert.ok(finding);
  assert.equal(finding.path, 'supabase/migrations/2_relax.sql');
});

test('a dropped table produces no finding and is recorded as not applicable', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.temp_notes (id uuid primary key);\n',
    'supabase/migrations/2_drop.sql': 'drop table if exists public.temp_notes;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'table:public.temp_notes').status, 'not_applicable');
});

test('a renamed table carries its row level security state to the new name', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\n',
    'supabase/migrations/2_rename.sql': 'alter table public.notes rename to entries;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'table:public.entries').status, 'scanned');
  assert.equal(coverageFor(result, 'table:public.notes'), undefined);
});

test('a permissive write policy is urgent and a later drop of it clears the finding', async () => {
  const open = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\ncreate policy "anyone writes" on public.notes for insert with check (true);\n',
  });
  const finding = open.findings.find((entry) => entry.ruleId === 'config.supabase.permissive-write-policy');
  assert.ok(finding);
  assert.equal(finding.severity, 'urgent');
  const closed = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\ncreate policy "anyone writes" on public.notes for insert with check (true);\n',
    'supabase/migrations/2_fix.sql': 'drop policy "anyone writes" on public.notes;\ncreate policy "owner writes" on public.notes for insert with check (auth.uid() = owner_id);\n',
  });
  assert.deepEqual(ruleIds(closed), []);
});

test('a read policy with USING (true) is not a write finding', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\ncreate policy "public read" on public.notes for select using (true);\n',
  });
  assert.deepEqual(ruleIds(result), []);
});

test('a non-public schema table is not judged here', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table internal.jobs (id uuid primary key);\n',
  });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'table:internal.jobs').status, 'not_applicable');
});

test('a DO block naming a table makes that table a gap rather than a clean or flagged result', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\nalter table public.notes enable row level security;\n',
    'supabase/migrations/2_dynamic.sql': 'do $$ begin execute \'alter table public.notes disable row level security\'; end $$;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  const record = coverageFor(result, 'table:public.notes');
  assert.equal(record.status, 'gap');
  assert.match(record.reason, /dynamic SQL/);
});

test('dynamic SQL naming no table makes every table a gap', async () => {
  const result = await run({
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\n',
    'supabase/migrations/2_dynamic.sql': 'do $$ begin execute format(\'alter table %I enable row level security\', target); end $$;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'table:public.notes').status, 'gap');
});

test('an unterminated dollar-quoted body is a file gap, not a clean read', async () => {
  const result = await run({
    'supabase/migrations/1_broken.sql': 'do $$ begin\n  perform 1;\n',
  });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'supabase/migrations/1_broken.sql').status, 'gap');
});

test('semicolons inside literals and dollar quotes do not split statements', () => {
  const split = splitSqlStatements("create table public.a (b text default 'x;y');\n$$ a; b $$;\n-- c;\n");
  assert.equal(split.unterminated, null);
  assert.equal(split.statements.length, 2);
  assert.match(split.statements[0].text, /default 'x;y'/);
});

test('replayMigrations keeps policies through a rename', () => {
  const replay = replayMigrations([
    { path: 'a.sql', text: 'create table public.t (id int);\ncreate policy p on public.t for all using (true);\n' },
    { path: 'b.sql', text: 'alter table public.t rename to u;\n' },
  ]);
  assert.equal(replay.tables.get('public.u').policies.size, 1);
});

// -- Firebase ------------------------------------------------------------------

test('an unconditional Firestore rule is urgent and a conditional one is not', async () => {
  const open = await run({ 'firestore.rules': 'service cloud.firestore {\n  match /{document=**} {\n    allow read, write: if true;\n  }\n}\n' });
  assert.deepEqual(ruleIds(open), ['config.firebase.public-rule']);
  assert.equal(open.findings[0].severity, 'urgent');
  const guarded = await run({ 'firestore.rules': 'service cloud.firestore {\n  match /u/{id} {\n    allow read, write: if request.auth != null;\n  }\n}\n' });
  assert.deepEqual(ruleIds(guarded), []);
});

test('a storage rule with no condition at all is unconditional', async () => {
  const result = await run({ 'storage.rules': 'match /b/{f} {\n  allow write;\n}\n' });
  assert.deepEqual(ruleIds(result), ['config.firebase.public-rule']);
});

test('database.rules.json with true read or write is urgent and false is clean', async () => {
  const open = await run({ 'database.rules.json': JSON.stringify({ rules: { posts: { '.read': true, '.write': false } } }) });
  assert.deepEqual(ruleIds(open), ['config.firebase.database-rules-public']);
  const closed = await run({ 'database.rules.json': JSON.stringify({ rules: { posts: { '.read': 'auth != null', '.write': false } } }) });
  assert.deepEqual(ruleIds(closed), []);
});

test('unreadable database rules are a gap, not a clean result', async () => {
  const result = await run({ 'database.rules.json': '{ not json' });
  assert.deepEqual(ruleIds(result), []);
  assert.equal(coverageFor(result, 'database.rules.json').status, 'gap');
});

// -- tracked env files ---------------------------------------------------------

test('a tracked env file is important, and urgent only with a secret-shaped value', async () => {
  const plain = await run({ '.env': 'PORT=3000\nNODE_ENV=production\n' });
  const plainFinding = plain.findings.find((entry) => entry.ruleId === 'config.env.tracked-file');
  assert.equal(plainFinding.severity, 'important');
  assert.equal(plainFinding.title, 'environment file committed to Git');
  const secret = await run({ '.env.production': 'API_SECRET=AKIA7Q3M9Z2X6C8V4B1N\n' });
  const secretFinding = secret.findings.find((entry) => entry.ruleId === 'config.env.tracked-file');
  assert.equal(secretFinding.severity, 'urgent');
  assert.equal(secretFinding.occurrences[0].evidence.includes('AKIA7Q3M9Z2X6C8V4B1N'), false);
  assert.match(secretFinding.occurrences[0].evidence, /redacted/);
});

test('placeholder values and variable references never raise the severity', async () => {
  const result = await run({ '.env.local': 'API_SECRET=your-secret-here\nTOKEN=${VAULT_TOKEN}\n' });
  assert.equal(result.findings.find((entry) => entry.ruleId === 'config.env.tracked-file').severity, 'important');
  assert.equal(secretShapedValue('API_SECRET', 'your-secret-here'), null);
  assert.equal(secretShapedValue('API_SECRET', '${VAULT_TOKEN}'), null);
});

test('sample and example env files are never flagged', async () => {
  const result = await run({ '.env.example': 'API_SECRET=AKIA7Q3M9Z2X6C8V4B1N\n', '.env.sample': 'TOKEN=abc\n', 'config/.env.template': 'A=b\n' });
  assert.deepEqual(ruleIds(result), []);
});

// -- build source maps ---------------------------------------------------------

test('a tracked build source map is a smaller finding that claims no public exposure', async () => {
  const result = await run({ 'dist/app.js.map': '{}', '.next/static/chunks/x.js.map': '{}', 'src/app.js.map': '{}' });
  const maps = result.findings.filter((entry) => entry.ruleId === 'config.build.tracked-source-map');
  assert.deepEqual(maps.map((entry) => entry.path).sort(), ['.next/static/chunks/x.js.map', 'dist/app.js.map']);
  assert.equal(maps[0].severity, 'smaller');
  assert.equal(maps[0].title, 'tracked production build source map detected');
  assert.equal(/public|internet|reachab/i.test(maps[0].impact), false);
  assert.match(maps[0].impact, /does not determine whether the file is served/);
});

// -- GitHub Actions ------------------------------------------------------------

const PR_TARGET_WORKFLOW = `name: build
on:
  pull_request_target:
    types: [opened]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - run: npm test
`;

test('pull_request_target with a checkout of the pull request head is urgent', async () => {
  const result = await run({ '.github/workflows/build.yml': PR_TARGET_WORKFLOW });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.actions.pull-request-target-checkout');
  assert.ok(finding);
  assert.equal(finding.severity, 'urgent');
});

test('pull_request_target without a head checkout is not flagged', async () => {
  const result = await run({ '.github/workflows/build.yml': PR_TARGET_WORKFLOW.replace(/\n        with:\n          ref: [^\n]*\n/, '\n') });
  assert.equal(result.findings.some((entry) => entry.ruleId === 'config.actions.pull-request-target-checkout'), false);
});

test('event data interpolated into a run script is important', async () => {
  const result = await run({
    '.github/workflows/title.yml': `name: t
on: pull_request
permissions:
  contents: read
jobs:
  t:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo "\${{ github.event.pull_request.title }}"
`,
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.actions.event-interpolation-in-run');
  assert.ok(finding);
  assert.equal(finding.severity, 'important');
});

test('the same script reading the value from env is not flagged', async () => {
  const result = await run({
    '.github/workflows/title.yml': `name: t
on: pull_request
permissions:
  contents: read
jobs:
  t:
    runs-on: ubuntu-latest
    steps:
      - env:
          TITLE: \${{ github.event.pull_request.title }}
        run: echo "$TITLE"
`,
  });
  assert.equal(result.findings.some((entry) => entry.ruleId === 'config.actions.event-interpolation-in-run'), false);
});

test('secrets with no permissions block is a smaller finding whose wording does not claim the workflow is unsafe', async () => {
  const result = await run({
    '.github/workflows/deploy.yml': `name: deploy
on: push
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: deploy --token "$T"
        env:
          T: \${{ secrets.DEPLOY_TOKEN }}
`,
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.actions.no-explicit-permissions');
  assert.ok(finding);
  assert.equal(finding.severity, 'smaller');
  assert.equal(finding.title, 'no explicit least-privilege permissions block recognized; repository or organization defaults were not inspected');
  assert.match(finding.impact, /does not read those defaults/);
});

test('a workflow-level permissions block covers its jobs and a job-level block covers itself', async () => {
  const workflowLevel = await run({
    '.github/workflows/deploy.yml': `name: deploy
on: push
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: deploy
        env:
          T: \${{ secrets.DEPLOY_TOKEN }}
`,
  });
  assert.equal(workflowLevel.findings.some((entry) => entry.ruleId === 'config.actions.no-explicit-permissions'), false);
  const jobLevel = await run({
    '.github/workflows/deploy.yml': `name: deploy
on: push
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - run: deploy
        env:
          T: \${{ secrets.DEPLOY_TOKEN }}
`,
  });
  assert.equal(jobLevel.findings.some((entry) => entry.ruleId === 'config.actions.no-explicit-permissions'), false);
});

test('unpinned third-party actions are smaller findings and GitHub-owned actions are exempt', async () => {
  const result = await run({
    '.github/workflows/ci.yml': `name: ci
on: push
permissions:
  contents: read
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: github/codeql-action/init@v3
      - uses: pnpm/action-setup@v4
      - uses: docker/login-action@2b9648f4fb69f7f9a9c07a2ad0d81a1e0e1a3e64
`,
  });
  const unpinned = result.findings.filter((entry) => entry.ruleId === 'config.actions.unpinned-action');
  assert.equal(unpinned.length, 1);
  assert.match(unpinned[0].occurrences[0].evidence, /pnpm\/action-setup@v4/);
  assert.equal(unpinned[0].severity, 'smaller');
});

test('a workflow the reader cannot interpret is a gap with no findings', async () => {
  const result = await run({
    '.github/workflows/anchors.yml': `name: ci
on: push
defaults: &base
  run:
    shell: bash
jobs:
  ci:
    <<: *base
    runs-on: ubuntu-latest
`,
  });
  assert.deepEqual(ruleIds(result), []);
  const record = coverageFor(result, '.github/workflows/anchors.yml');
  assert.equal(record.status, 'gap');
  assert.match(record.reason, /could not be read/);
});

test('the workflow reader handles block scalars, flow collections and nested steps', () => {
  const parsed = parseWorkflowYaml(`on: [push, pull_request]
permissions: {contents: read}
jobs:
  a:
    steps:
      - name: one
        run: |
          line one
          line two
      - uses: x/y@v1
`);
  assert.equal(parsed.gap, null);
  assert.deepEqual(parsed.document.on, ['push', 'pull_request']);
  assert.deepEqual(parsed.document.permissions, { contents: 'read' });
  assert.equal(parsed.document.jobs.a.steps.length, 2);
  assert.equal(parsed.document.jobs.a.steps[0].run, 'line one\nline two');
  assert.equal(parsed.document.jobs.a.steps[1].uses, 'x/y@v1');
});

// -- Dockerfile ----------------------------------------------------------------

test('a literal secret in any stage is urgent and notes image history', async () => {
  const result = await run({
    Dockerfile: `FROM node:20 AS build
ENV NPM_TOKEN=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
RUN npm ci
FROM node:20-slim
COPY --from=build /app /app
USER node
`,
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.docker.literal-secret');
  assert.ok(finding);
  assert.equal(finding.severity, 'urgent');
  assert.match(finding.impact, /image history/);
  assert.equal(finding.occurrences[0].evidence.includes('ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), false);
  assert.equal(result.findings.some((entry) => entry.ruleId === 'config.docker.no-final-user'), false);
});

test('variable references and BuildKit secret mounts are not findings', async () => {
  const result = await run({
    Dockerfile: `FROM node:20
ARG NPM_TOKEN
ENV NPM_TOKEN=$NPM_TOKEN
RUN --mount=type=secret,id=npm npm ci
USER node
`,
  });
  assert.deepEqual(ruleIds(result), []);
});

test('a final stage with no USER is a smaller finding judged on the final stage alone', async () => {
  const result = await run({
    Dockerfile: `FROM node:20 AS build
USER node
RUN npm ci
FROM node:20-slim
COPY --from=build /app /app
`,
  });
  const finding = result.findings.find((entry) => entry.ruleId === 'config.docker.no-final-user');
  assert.ok(finding);
  assert.equal(finding.severity, 'smaller');
  assert.match(finding.occurrences[0].evidence, /node:20-slim/);
});

// -- scanner integration -------------------------------------------------------

test('scanConfig reports a gap when the tracked-file list is unavailable', async () => {
  const created = await fixture({ '.env': 'A=b\n' });
  try {
    const result = await scanConfig({ root: created.root, trackedPaths: null });
    assert.deepEqual(result.findings, []);
    assert.equal(result.coverage[0].status, 'gap');
    assert.equal(result.issue, true);
  } finally { await created.cleanup(); }
});

test('scanProject runs the config scanner from Git and never flags an ignored file', async () => {
  const created = await gitFixture({
    '.gitignore': '.env.local\n',
    'supabase/migrations/1_init.sql': 'create table public.notes (id uuid primary key);\n',
    'src/app.js': 'export const ok = true;\n',
  });
  try {
    await writeFile(join(created.root, '.env.local'), 'API_SECRET=AKIA7Q3M9Z2X6C8V4B1N\n');
    const result = await scanProject({ project: { path: created.root }, root: created.root, runCommand: npmRunner() });
    const config = result.findings.filter((finding) => finding.scanner === 'config');
    assert.deepEqual(config.map((finding) => finding.ruleId), ['config.supabase.rls-disabled']);
    assert.equal(result.coverage.some((entry) => entry.scanner === 'config' && entry.path === 'table:public.notes' && entry.status === 'scanned'), true);
    assert.equal(result.coverage.some((entry) => entry.scanner === 'config' && entry.path === '.env.local'), false);
  } finally { await created.cleanup(); }
});

test('an untracked env file is not reported as committed to Git', async () => {
  const created = await gitFixture({ 'src/app.js': 'export const ok = true;\n' });
  try {
    await writeFile(join(created.root, '.env'), 'PORT=3000\n');
    const result = await scanProject({ project: { path: created.root }, root: created.root, runCommand: npmRunner() });
    assert.equal(result.findings.some((finding) => finding.ruleId === 'config.env.tracked-file'), false);
    created.git('add', '-A');
    created.git('commit', '-qm', 'add env');
    const after = await scanProject({ project: { path: created.root }, root: created.root, runCommand: npmRunner() });
    assert.equal(after.findings.some((finding) => finding.ruleId === 'config.env.tracked-file'), true);
  } finally { await created.cleanup(); }
});
