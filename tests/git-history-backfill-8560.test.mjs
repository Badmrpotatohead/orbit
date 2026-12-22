// #8560 — git history backfill for ordinary repositories.
// A temporary repo with ordinary commit messages, a credential-looking string
// (built at runtime), a merge, a bot commit and an Orbit auto commit is
// imported into Orbit's own record through orbit_bootstrap_from_git's
// mode="history" path, and read back through orbit_timeline_list.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnGit } from './helpers/git.mjs';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS,
  GIT_HISTORY_IMPORT_MAX_FILES_PER_COMMIT,
  bootstrapProjectFromGit,
  getGitHistoryImportStatus,
  importGitHistory,
  startGitHistoryImport,
} from '../src/git-bootstrap.js';
import { listGitImportEntries, listImportedGitCommits } from '../src/git-import-entry-store.js';
import { createAppReadToolCategory } from '../src/mcp-tools/app-read.js';
import { importedCommitEvent } from '../src/mcp-tools/app-read-history.js';
import { RESPONSE_BUDGET_CHARS } from '../src/mcp-tools/app-read-workspace.js';
import { MCP_AMBIGUOUS_WRITE_REASONS } from '../src/mcp-tool-effects.js';
import { REPO_EFFECT_CONTROL_PLANE_WRITE, classifyMcpRepositoryEffect } from '../src/mcp-repo-effect-classifier.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const testRoot = join(tmpdir(), `orbit-git-history-8560-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
after(() => { rmSync(testRoot, { recursive: true, force: true }); });

// Credential-looking fixtures are assembled at runtime (commit gate).
const FAKE_GITHUB = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const FAKE_SK = ['sk', 'live', 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2'].join('_');
const AUTHOR_EMAIL = ['orbit-history', 'example.invalid'].join('@');
const PROJECT_AGENT = (project) => ({
  sessionProjectSlug: project,
  effectiveProjectSlug: project,
  options: { authorization: { authority: 'project-agent', credentialKind: ['project', 'token'].join('-'), requestedProject: project } },
});

// Every git call goes through the sanitized test helper (#5936).
function git(repo, args, { input = null, env = {} } = {}) {
  const result = spawnGit(repo, args, {
    extraEnv: env,
    spawnOpts: input === null ? {} : { input, encoding: 'buffer' },
  });
  if (result.status !== 0) throw new Error(String(result.stderr || `git ${args.join(' ')} failed`));
  return Buffer.isBuffer(result.stdout) ? result.stdout : String(result.stdout).trim();
}

let minute = 0;
function stamp() {
  minute += 1;
  const date = `2025-03-0${1 + Math.floor(minute / 60)}T10:${String(minute % 60).padStart(2, '0')}:00+02:00`;
  return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
}

function commit(repo, files, message, { author = null } = {}) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content, 'utf8');
    git(repo, ['add', '--', path]);
  }
  const args = ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-q', '-m', message];
  if (author) args.push(`--author=${author}`);
  git(repo, args, { env: stamp() });
  return git(repo, ['rev-parse', 'HEAD']);
}

function createRepo(name) {
  const repo = join(testRoot, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', AUTHOR_EMAIL]);
  git(repo, ['config', 'user.name', 'Dana Rivers']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  return repo;
}

function buildOrdinaryRepo() {
  const repo = createRepo(`ordinary-${randomUUID().slice(0, 8)}`);
  const hashes = {};
  hashes.readme = commit(repo, { 'README.md': '# Demo\n' }, 'Initial commit');
  hashes.login = commit(repo, { 'src/auth/login.js': 'export const login = 1;\n' },
    `Add login page\n\nUses the session cookie for now.\n\nCo-authored-by: Sam Lee <${AUTHOR_EMAIL}>`);
  hashes.secret = commit(repo, { 'config/app.json': '{}\n' },
    `Rotate the deploy key ${FAKE_SK}\n\nOld value was ${FAKE_GITHUB} and is revoked.`);
  git(repo, ['checkout', '-q', '-b', 'feature']);
  hashes.flow = commit(repo, { 'src/auth/flow.js': 'export const flow = 2;\n' }, 'Change auth flow to use refresh tokens');
  git(repo, ['checkout', '-q', 'main']);
  hashes.docs = commit(repo, { 'docs/setup.md': 'setup\n' }, 'Document local setup');
  git(repo, ['-c', 'core.hooksPath=.git/no-hooks', 'merge', '-q', '--no-ff', '-m', "Merge branch 'feature'", 'feature'], { env: stamp() });
  hashes.merge = git(repo, ['rev-parse', 'HEAD']);
  hashes.bot = commit(repo, { 'package.json': '{"v":2}\n' }, 'Bump lodash from 4.17.20 to 4.17.21',
    { author: `dependabot[bot] <${['bot', 'example.invalid'].join('@')}>` });
  hashes.auto = commit(repo, { 'notes.txt': 'n\n' }, 'chore: completion projection [orbit-auto]');
  const many = {};
  for (let index = 0; index < 60; index += 1) many[`assets/icon-${String(index).padStart(2, '0')}.svg`] = `<svg>${index}</svg>\n`;
  hashes.many = commit(repo, many, 'Add icon set');
  return { repo, hashes };
}

function configFor(repo, slug = 'demo') {
  return { projects: { [slug]: { path: repo, nextPromptNumber: 7, display_name: 'Demo' } }, settings: {} };
}

function repoSnapshot(repo) {
  return {
    head: git(repo, ['rev-parse', 'HEAD']),
    status: git(repo, ['status', '--porcelain', '--untracked-files=all']),
    refs: git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
  };
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function timelineSources(db, config) {
  return {
    readTimeline: () => ({ events: [], total: 0, cached: false }),
    readImportedCommits: ({ project, search, limit }) => {
      const read = listImportedGitCommits(db, { project, search, limit });
      return { total: read.total, events: read.rows.map((row) => importedCommitEvent(row, config.projects[row.project]?.display_name)) };
    },
  };
}

test('#8560 an ordinary repo imports as derived commit records without touching prompt numbers or the repo', async () => {
  const { repo, hashes } = buildOrdinaryRepo();
  const db = new Database(':memory:');
  const config = configFor(repo);
  let saves = 0;
  const before = repoSnapshot(repo);
  try {
    const preview = await bootstrapProjectFromGit({ db, config, project: 'demo', dryRun: true, mode: 'history', saveConfig: () => { saves += 1; } });
    assert.equal(preview.outcome, 'ok');
    assert.equal(preview.dry_run, true);
    assert.equal(preview.would_import, 6, 'readme, login, secret, flow, docs, icons');
    assert.equal(tableExists(db, 'git_import_entries'), true);
    assert.equal(listGitImportEntries(db, 'demo').length, 0, 'dry run writes nothing');

    const result = await bootstrapProjectFromGit({ db, config, project: 'demo', dryRun: false, mode: 'history', saveConfig: () => { saves += 1; } });
    assert.equal(result.outcome, 'ok', JSON.stringify(result));
    assert.equal(result.imported, 6);
    assert.deepEqual(result.skipped, { merge: 1, automated: 1, bot: 1, unparseable: 0 });
    assert.equal(result.counter_update, 'unchanged-history-mode');
    assert.deepEqual(result.writes, { git_import_entries: 6, counter: false, repository: false });
    assert.equal(result.text, 'Imported 6 commits from git.');

    // No prompt numbers raised or consumed, no completions, no repo writes.
    assert.equal(config.projects.demo.nextPromptNumber, 7);
    assert.equal(saves, 0, 'config was never saved');
    assert.equal(tableExists(db, 'prompts'), false);
    assert.equal(tableExists(db, 'completion_registrations'), false);
    assert.equal(tableExists(db, 'git_bootstrap_runs'), false, 'the convention importer run table is not used');
    assert.equal(existsSync(join(repo, 'COMPLETION_LOG.md')), false);
    assert.deepEqual(repoSnapshot(repo), before, 'HEAD, refs and the working tree are unchanged');

    const rows = listGitImportEntries(db, 'demo');
    const byHash = new Map(rows.map((row) => [row.source_commit_hash, row]));
    for (const skipped of [hashes.merge, hashes.bot, hashes.auto]) assert.equal(byHash.has(skipped), false);
    const login = byHash.get(hashes.login);
    assert.equal(login.parse_kind, 'foreign-format');
    assert.equal(login.imported_prompt_number, null);
    assert.equal(login.record_type, 'git-derived');
    assert.equal(login.earned_by_orbit_prompt, 0);
    assert.equal(login.queue_row_id, null);
    assert.equal(login.subject, 'Add login page');
    assert.equal(login.author_name, 'Dana Rivers');
    assert.equal(login.body_excerpt, 'Uses the session cookie for now.', 'trailers (and their emails) are dropped');
    assert.equal(login.committed_at, '2025-03-01T10:02:00+02:00');
    assert.deepEqual(JSON.parse(login.files_json), ['src/auth/login.js']);
    assert.equal(login.files_total, 1);
    assert.equal(login.import_source, 'git-history-import');
    assert.equal(byHash.get(hashes.flow).subject, 'Change auth flow to use refresh tokens', 'commits merged from a branch are imported');

    const icons = byHash.get(hashes.many);
    assert.equal(icons.files_total, 60);
    assert.equal(JSON.parse(icons.files_json).length, GIT_HISTORY_IMPORT_MAX_FILES_PER_COMMIT);

    const everything = JSON.stringify(rows);
    for (const secret of [FAKE_GITHUB, FAKE_SK, AUTHOR_EMAIL]) assert.equal(everything.includes(secret), false, `stored: ${secret.slice(0, 6)}`);
    const secretRow = byHash.get(hashes.secret);
    assert.match(secretRow.subject, /^Rotate the deploy key \[/);
    assert.match(secretRow.body_excerpt, /^Old value was \[REDACTED:github-token\] and is revoked\.$/);
    assert.equal(everything.includes('export const login'), false, 'file contents are never stored');

    // Idempotent: a second run imports nothing; a new commit imports one.
    const again = await importGitHistory({ db, config, project: 'demo' });
    assert.equal(again.imported, 0);
    assert.equal(again.already_imported, 6);
    assert.equal(again.text, 'History is up to date: 6 commits imported from git, nothing new.');
    const added = commit(repo, { 'src/auth/logout.js': 'export const logout = 3;\n' }, 'Add logout button');
    const third = await importGitHistory({ db, config, project: 'demo' });
    assert.equal(third.imported, 1);
    assert.equal(listGitImportEntries(db, 'demo').length, 7);
    assert.equal(listGitImportEntries(db, 'demo').some((row) => row.source_commit_hash === added), true);
    assert.equal(config.projects.demo.nextPromptNumber, 7);

    const status = getGitHistoryImportStatus(db, 'demo');
    assert.equal(status.status, 'done');
    assert.equal(status.imported_total, 7);
    assert.equal(status.text, 'Imported 1 commits from git.');
  } finally {
    db.close();
  }
});

test('#8560 the cap bounds a run and reports what was left out; later runs continue newest-first', async () => {
  const { repo } = buildOrdinaryRepo();
  const db = new Database(':memory:');
  const config = configFor(repo);
  try {
    const capped = await importGitHistory({ db, config, project: 'demo', maxCommits: 3 });
    assert.equal(capped.commits_read, 3);
    assert.equal(capped.limits.max_commits, 3);
    assert.equal(capped.older_not_imported, capped.commits_in_path - 3);
    assert.ok(capped.imported <= 3);
    assert.match(capped.text, /older commits were left out by the import limit/);
    const full = await importGitHistory({ db, config, project: 'demo' });
    assert.equal(full.limits.max_commits, GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS);
    assert.equal(full.older_not_imported, 0);
    assert.equal(listGitImportEntries(db, 'demo').length, 6);
  } finally {
    db.close();
  }
});

test('#8560 a large repo imports in batches without blocking the event loop', async () => {
  const repo = createRepo('large');
  const total = 2_300;
  const chunks = [];
  for (let index = 0; index < total; index += 1) {
    const subject = `Update module ${index}`;
    const content = Buffer.from(`${index}\n`);
    chunks.push(Buffer.from(`blob\nmark :${index + 1}\ndata ${content.length}\n`), content);
    chunks.push(Buffer.from(
      `commit refs/heads/main\nauthor Dana Rivers <${AUTHOR_EMAIL}> ${1700000000 + index} +0000\n`
      + `committer Dana Rivers <${AUTHOR_EMAIL}> ${1700000000 + index} +0000\n`
      + `data ${Buffer.byteLength(subject)}\n${subject}\nM 100644 :${index + 1} src/m-${index % 97}.js\n\n`,
    ));
  }
  chunks.push(Buffer.from('done\n'));
  git(repo, ['fast-import', '--quiet'], { input: Buffer.concat(chunks) });
  git(repo, ['reset', '-q', '--hard', 'main']);
  const db = new Database(':memory:');
  const config = configFor(repo, 'large');
  let maxGap = 0;
  let last = Date.now();
  const ticker = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 10);
  try {
    const progress = [];
    const started = startGitHistoryImport({ db, config, project: 'large', onProgress: (p) => progress.push(p) });
    assert.equal(started.started, true);
    assert.equal(startGitHistoryImport({ db, config, project: 'large' }).alreadyRunning, true, 'one import per project');
    const result = await started.promise;
    assert.equal(result.outcome, 'ok', JSON.stringify(result));
    assert.equal(result.imported, GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS);
    assert.equal(result.older_not_imported, total - GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS);
    assert.ok(progress.length >= 10, 'progress is reported per batch');
    assert.equal(progress.at(-1).processed, GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS);
    assert.ok(maxGap < 1_500, `event loop was blocked for ${maxGap}ms`);
    console.log(`[8560] large repo: ${result.imported} of ${result.commits_in_path} commits imported in ${progress.length} batches; longest event-loop stall ${maxGap}ms`);
    const status = getGitHistoryImportStatus(db, 'large');
    assert.equal(status.running, false);
    assert.equal(status.text, 'Imported 2,000 commits from git. 300 older commits were left out by the import limit.');
    const newest = listImportedGitCommits(db, { project: 'large', limit: 1 }).rows[0];
    assert.equal(newest.subject, `Update module ${total - 1}`, 'the newest commits are the ones imported');
  } finally {
    clearInterval(ticker);
    db.close();
  }
});

test('#8560 orbit_timeline_list shows imported commits within the reply budget and finds "when did we change X"', async () => {
  const { repo, hashes } = buildOrdinaryRepo();
  const db = new Database(':memory:');
  const config = configFor(repo);
  try {
    await importGitHistory({ db, config, project: 'demo' });
    const category = createAppReadToolCategory({ sources: timelineSources(db, config) });
    const res = await category.execute('orbit_timeline_list', { type: 'commit' }, PROJECT_AGENT('demo'));
    const text = res.content[0].text;
    assert.ok(text.length <= RESPONSE_BUDGET_CHARS + 200, `reply is ${text.length} chars`);
    const body = JSON.parse(text);
    assert.equal(body.ok, true);
    assert.equal(body.matched, 6);
    assert.equal(body.events[0].type, 'commit');
    assert.equal(body.events[0].commit, hashes.many, 'newest first; the full hash survives redaction');
    assert.equal(body.events[0].label, 'Imported from git history (not an Orbit run)');
    assert.equal(body.events[0].files.length, 10);
    assert.equal(body.events[0].filesTotal, 60);
    for (const secret of [FAKE_GITHUB, FAKE_SK, AUTHOR_EMAIL]) assert.equal(text.includes(secret), false);

    const found = JSON.parse((await category.execute('orbit_timeline_list', { search: 'auth flow' }, PROJECT_AGENT('demo'))).content[0].text);
    assert.equal(found.ok, true, JSON.stringify(found).slice(0, 600));
    assert.equal(found.matched, 1);
    assert.equal(found.events[0].commit, hashes.flow);
    assert.equal(found.events[0].subject, 'Change auth flow to use refresh tokens');
    assert.equal(found.events[0].author, 'Dana Rivers');
    const byPath = JSON.parse((await category.execute('orbit_timeline_list', { search: 'src/auth' }, PROJECT_AGENT('demo'))).content[0].text);
    assert.deepEqual(byPath.events.map((event) => event.commit).sort(), [hashes.flow, hashes.login].sort());

    // A project-scoped call without a type merges commits into the feed.
    const merged = JSON.parse((await category.execute('orbit_timeline_list', {}, PROJECT_AGENT('demo'))).content[0].text);
    assert.equal(merged.events.filter((event) => event.type === 'commit').length, 6);
    // Another project's session cannot read this project's commits.
    const other = await category.execute('orbit_timeline_list', { type: 'commit', project: 'demo' }, PROJECT_AGENT('elsewhere'));
    assert.equal(JSON.parse(other.content[0].text).code, 'project_scope_mismatch');
    const bad = JSON.parse((await category.execute('orbit_timeline_list', { type: 'deploy', search: 'x' }, PROJECT_AGENT('demo'))).content[0].text);
    assert.equal(bad.code, 'invalid_search');

    console.log(`[8560] sample reply excerpt: ${JSON.stringify(found.events[0]).slice(0, 400)}`);
  } finally {
    db.close();
  }
});

test('#8560 not-a-repo and empty repos report plainly; classification stays an Orbit-record write', async () => {
  const db = new Database(':memory:');
  try {
    const plain = join(testRoot, 'not-a-repo');
    mkdirSync(plain, { recursive: true });
    const outside = await importGitHistory({ db, config: { projects: { plain: { path: plain } } }, project: 'plain', gitTimeoutMs: 20_000 });
    // A temp folder may sit inside some other repository on a developer machine.
    if (outside.outcome === 'not_git') {
      assert.equal(getGitHistoryImportStatus(db, 'plain').text, 'This folder is not a git repository, so there is no history to import.');
    }
    const empty = createRepo('empty');
    const result = await importGitHistory({ db, config: { projects: { empty: { path: empty } } }, project: 'empty' });
    assert.equal(result.outcome, 'empty');
    assert.equal(getGitHistoryImportStatus(db, 'empty').text, 'This folder has no commits yet, so there is no history to import.');
    assert.equal(getGitHistoryImportStatus(db, 'never').text, 'Git history has not been imported for this project yet.');
  } finally {
    db.close();
  }
  assert.match(MCP_AMBIGUOUS_WRITE_REASONS.orbit_bootstrap_from_git, /never writes the repository/);
  const effect = classifyMcpRepositoryEffect('orbit_bootstrap_from_git', { project: 'demo', dryRun: false, mode: 'history' });
  assert.equal(effect?.effect ?? effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
});

test('#8560 wiring: MCP schema, timeline enum, server source, routes and the import wizard trigger', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const mcp = read('src/mcp-server.js');
  assert.match(mcp, /mode: \{ type: 'string', enum: \['convention', 'history'\]/);
  // #8613 added 'session' (recorded outside sessions) after 'commit'.
  assert.match(mcp, /enum: \['prompt', 'deploy', 'coordinator', 'qa', 'commit', 'session'\]/);
  assert.match(mcp, /startGitHistoryImport\(\{/);
  const server = read('src/server.js');
  assert.match(server, /readImportedCommits: \(\{ project = null, search = '', limit = 30 \} = \{\}\) => \{/);
  const settings = read('src/routes/settings.js');
  assert.match(settings, /app\.get\('\/api\/projects\/:slug\/git-history-import', requireLocalhost/);
  assert.match(settings, /app\.post\('\/api\/projects\/:slug\/git-history-import', requireLocalhost/);
  assert.match(settings, /historyImport = startGitHistoryImport\(\{ db: getDb\(\), config: loadConfig\(\), project: cleanSlug, log \}\)\.status;/);
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'latin1');
  assert.match(dashboard, /window\.orbitGitHistoryImport\?\.startForResults\?\.\(_ipw\.importResults/);
  // Startup never runs the import for existing projects.
  assert.equal(/startGitHistoryImport/.test(server), false);
});
