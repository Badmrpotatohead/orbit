// #8613 — Watch mode 1: Claude Code and Codex sessions Orbit did not run.
// Fixture transcripts use the field shapes read from real files on the
// operator's machine (Claude Code desktop and Codex Desktop, 2026-11). The
// credential-looking strings are built at runtime so no literal sits here.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  defaultTranscriptRoots,
  createProjectMatcher,
  orbitLaunchEvidence,
  scanWatchedSessions,
  scrubWatchedSessionText,
} from '../src/session-watch.js';
import {
  WATCHED_SESSION_PROMPT_CHARS,
  listWatchedSessions,
  recordWatchedSessionSource,
  upsertWatchedSession,
} from '../src/watched-session-store.js';
import { createAppReadToolCategory } from '../src/mcp-tools/app-read.js';
import { watchedSessionEvent } from '../src/mcp-tools/app-read-history.js';
import { createFindingsToolCategory, watchedSessionsForFindingsSearch, normalizeFindingsAdd } from '../src/mcp-tools/findings.js';
import { createWatchSessionsToolCategory } from '../src/mcp-tools/watch-sessions.js';
import { MCP_AMBIGUOUS_WRITE_REASONS, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { REPO_EFFECT_CONTROL_PLANE_WRITE, REPO_EFFECT_READ_ONLY, classifyMcpRepositoryEffect } from '../src/mcp-repo-effect-classifier.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const root = join(tmpdir(), `orbit-session-watch-8613-${randomUUID()}`);
after(() => rmSync(root, { recursive: true, force: true }));

const FAKE_GITHUB = ['ghp', 'A1b2C3d4'.repeat(5)].join('_');
const FAKE_AWS = ['AKIA', 'QWERTYUIOPASDFGH'].join('');
const FAKE_SLACK = ['xoxb', '1234567890', 'abcdefghijKLMNOP'].join('-');
const FAKE_ENV_VALUE = 'Zx9'.repeat(10);
const KEY_HEADER = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
const KEY_BODY = 'MIIEowIBAAKCAQEA0123456789abcdefABCDEF';
const TOOL_OUTPUT_MARKER = 'TOOL-OUTPUT-NEVER-STORED';
const INTERMEDIATE_MARKER = 'INTERMEDIATE-ASSISTANT-NEVER-STORED';

const PROJECT_AGENT = (project) => ({
  sessionProjectSlug: project,
  effectiveProjectSlug: project,
  options: { authorization: { authority: 'project-agent', credentialKind: ['project', 'token'].join('-'), requestedProject: project } },
});

function jsonl(path, records) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function claudeUser(sessionId, cwd, timestamp, content, extra = {}) {
  return { type: 'user', sessionId, cwd, timestamp, entrypoint: 'claude-desktop', isSidechain: false, userType: 'external', uuid: randomUUID(), message: { role: 'user', content }, ...extra };
}

function claudeAssistant(sessionId, cwd, timestamp, content, extra = {}) {
  return { type: 'assistant', sessionId, cwd, timestamp, entrypoint: 'claude-desktop', isSidechain: false, userType: 'external', uuid: randomUUID(), message: { role: 'assistant', model: 'claude-opus-5-5', content }, ...extra };
}

function buildFixture() {
  const home = join(root, `home-${randomUUID().slice(0, 8)}`);
  const project = join(root, `demo-${randomUUID().slice(0, 8)}`);
  const other = join(root, `elsewhere-${randomUUID().slice(0, 8)}`);
  const linked = join(root, `linked-wt-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(project, '.git', 'worktrees', 'wt1'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(linked, { recursive: true });
  // The layout `git worktree add` leaves behind for a worktree outside the repo.
  writeFileSync(join(linked, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'wt1')}\n`);
  writeFileSync(join(project, '.git', 'worktrees', 'wt1', 'commondir'), '../..\n');
  const claude = join(home, '.claude', 'projects');
  const codex = join(home, '.codex', 'sessions');
  const ids = {
    human: randomUUID(), worktree: randomUUID(), orbitRun: randomUUID(), orbitUnmatched: randomUUID(),
    orbitContract: randomUUID(), unrelated: randomUUID(), codexHuman: randomUUID(), codexSubagent: randomUUID(),
  };

  jsonl(join(claude, 'C--demo', `${ids.human}.jsonl`), [
    { type: 'queue-operation', operation: 'enqueue', sessionId: ids.human, timestamp: '2026-11-20T10:00:00.000Z' },
    { type: 'custom-title', sessionId: ids.human, customTitle: 'Fix the login refresh flow' },
    claudeUser(ids.human, project, '2026-11-20T10:00:01.000Z', `Fix the login refresh token bug in src/auth.js. My token is ${FAKE_GITHUB} and AWS ${FAKE_AWS}.`, { origin: { kind: 'human' }, promptSource: 'sdk' }),
    claudeUser(ids.human, project, '2026-11-20T10:00:02.000Z', '<system-reminder>\nThe user is on Windows.\n</system-reminder>', { isMeta: true }),
    claudeAssistant(ids.human, project, '2026-11-20T10:01:00.000Z', [
      { type: 'thinking', thinking: 'hidden reasoning' },
      { type: 'text', text: INTERMEDIATE_MARKER },
      { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: join(project, 'src', 'auth.js'), old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: join(project, 'src', 'refresh.js'), content: 'x' } },
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test', description: 'run tests' } },
    ]),
    claudeUser(ids.human, project, '2026-11-20T10:01:30.000Z', [{ type: 'tool_result', tool_use_id: 't1', content: TOOL_OUTPUT_MARKER }]),
    claudeUser(ids.human, project, '2026-11-20T10:02:00.000Z', `<task-notification>\n<task-id>b1</task-id>\n</task-notification>`, { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    claudeUser(ids.human, project, '2026-11-20T10:03:00.000Z', `Also rotate this:\nMY_API_TOKEN=${FAKE_ENV_VALUE}\nand the slack one ${FAKE_SLACK}`, { origin: { kind: 'human' }, promptSource: 'sdk' }),
    claudeUser(ids.human, project, '2026-11-20T10:03:30.000Z', 'x'.repeat(10_000), { origin: { kind: 'human' }, promptSource: 'sdk' }),
    claudeAssistant(ids.human, project, '2026-11-20T10:04:00.000Z', [{ type: 'text', text: 'Sidechain chatter' }], { isSidechain: true }),
    claudeAssistant(ids.human, project, '2026-11-20T10:05:00.000Z', [{ type: 'text', text: 'Fixed the refresh rotation in src/auth.js; tests pass.' }]),
  ]);
  jsonl(join(claude, 'C--linked-wt', `${ids.worktree}.jsonl`), [
    claudeUser(ids.worktree, linked, '2026-11-21T09:00:00.000Z', 'Speed up the dashboard render loop', { entrypoint: 'cli' }),
    claudeAssistant(ids.worktree, linked, '2026-11-21T09:10:00.000Z', [{ type: 'text', text: KEY_HEADER + '\n' + KEY_BODY }], { entrypoint: 'cli' }),
  ]);
  jsonl(join(claude, 'C--run', `${ids.orbitRun}.jsonl`), [
    claudeUser(ids.orbitRun, project, '2026-11-22T09:00:00.000Z', `Read the complete task prompt from the absolute file path "${join(project, '.orbit-tmp', `orbit-prompt-501-${randomUUID()}.txt`)}". Read the file IN FULL, then execute its instructions exactly in the current working directory.`, { entrypoint: 'cli' }),
    claudeAssistant(ids.orbitRun, project, '2026-11-22T09:30:00.000Z', [{ type: 'text', text: 'done' }]),
  ]);
  jsonl(join(claude, 'C--run2', `${ids.orbitUnmatched}.jsonl`), [
    claudeUser(ids.orbitUnmatched, project, '2026-11-22T10:00:00.000Z', `Read the complete task prompt from the absolute file path "${join(project, '.orbit-tmp', `orbit-prompt-99999-${randomUUID()}.txt`)}".`, { entrypoint: 'cli' }),
  ]);
  jsonl(join(claude, 'C--run3', `${ids.orbitContract}.jsonl`), [
    claudeUser(ids.orbitContract, project, '2026-11-22T11:00:00.000Z', '[ORBIT SYSTEM — read before anything else]\nACTIVE PROJECT: demo\n...\nAUTHORITATIVE PROMPT NUMBER: #77.', { entrypoint: 'cli' }),
  ]);
  jsonl(join(claude, 'C--elsewhere', `${ids.unrelated}.jsonl`), [
    claudeUser(ids.unrelated, other, '2026-11-23T09:00:00.000Z', 'Unrelated work'),
  ]);
  jsonl(join(codex, '2026', '11', '24', `rollout-2026-11-24T08-00-00-${ids.codexHuman}.jsonl`), [
    { timestamp: '2026-11-24T08:00:00.000Z', type: 'session_meta', payload: { id: ids.codexHuman, session_id: ids.codexHuman, timestamp: '2026-11-24T08:00:00.000Z', cwd: join(project, 'src'), originator: 'Codex Desktop', source: 'vscode', thread_source: 'user' } },
    { timestamp: '2026-11-24T08:00:01.000Z', type: 'turn_context', payload: { cwd: join(project, 'src'), model: 'gpt-6.2-sol' } },
    { timestamp: '2026-11-24T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for the repo\nlots of rules' }, { type: 'input_text', text: '<environment_context>\n<cwd>x</cwd>\n</environment_context>' }] } },
    { timestamp: '2026-11-24T08:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add retry backoff to the webhook sender' }] } },
    { timestamp: '2026-11-24T08:05:00.000Z', type: 'event_msg', payload: { type: 'item_completed', item: { id: 'i1', type: 'FileChange', status: 'completed', changes: { [join(project, 'src', 'webhook.js')]: { type: 'update', unified_diff: '@@' } } } } },
    { timestamp: '2026-11-24T08:06:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: INTERMEDIATE_MARKER }] } },
    { timestamp: '2026-11-24T08:07:00.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Added exponential retry backoff to the webhook sender.' } },
  ]);
  jsonl(join(codex, '2026', '11', '24', `rollout-2026-11-24T09-00-00-${ids.codexSubagent}.jsonl`), [
    { timestamp: '2026-11-24T09:00:00.000Z', type: 'session_meta', payload: { id: ids.codexSubagent, cwd: project, originator: 'Codex Desktop', source: { subagent: { thread_spawn: { parent_thread_id: ids.codexHuman } } }, thread_source: 'subagent' } },
    { timestamp: '2026-11-24T09:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'child task' }] } },
  ]);
  const config = { projects: { demo: { path: project }, elsewhere2: { path: join(root, 'missing-folder') } } };
  return { home, project, linked, ids, config, roots: { claude: [claude], codex: [codex] }, humanFile: join(claude, 'C--demo', `${ids.human}.jsonl`) };
}

function queueDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT);
    CREATE TABLE prompts_archive (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT);
    INSERT INTO prompts (id, project, prompt_number) VALUES (501, 'demo', '8001');
    INSERT INTO prompts_archive (id, project, prompt_number) VALUES (400, 'demo', '77');
  `);
  return db;
}

function dumpStore(db) {
  return JSON.stringify([
    ...db.prepare('SELECT * FROM watched_sessions').all(),
    ...db.prepare('SELECT * FROM watched_session_sources').all(),
  ]);
}

test('#8613 the secret pass reuses Orbit\'s scanners and withholds what it cannot clean', () => {
  const cleaned = scrubWatchedSessionText(`token ${FAKE_GITHUB} aws ${FAKE_AWS} slack ${FAKE_SLACK}`);
  for (const secret of [FAKE_GITHUB, FAKE_AWS, FAKE_SLACK]) assert.equal(cleaned.text.includes(secret), false, secret);
  assert.ok(cleaned.redactions >= 3, JSON.stringify(cleaned));
  const env = scrubWatchedSessionText(`MY_API_TOKEN=${FAKE_ENV_VALUE}`);
  assert.equal(env.text.includes(FAKE_ENV_VALUE), false, env.text);
  assert.deepEqual(scrubWatchedSessionText(`${KEY_HEADER}\n${KEY_BODY}`), { text: '[REDACTED:private-key]', redactions: 1 });
  assert.deepEqual(scrubWatchedSessionText('plain words about a refactor'), { text: 'plain words about a refactor', redactions: 0 });
  // A token at the pre-scrub cut is never split and half-scanned.
  const long = `${'word '.repeat(1_199)}${FAKE_GITHUB} tail`;
  assert.equal(scrubWatchedSessionText(long).text.includes(FAKE_GITHUB.slice(0, 12)), false);
  assert.throws(() => upsertWatchedSession(new Database(':memory:'), { project: 'demo', harness: 'codex', sessionId: 'x' }), /secret scan/);
});

test('#8613 scan records outside sessions per project, skips Orbit runs, and stores only scrubbed summaries', async () => {
  const fixture = buildFixture();
  const db = queueDb();
  try {
    const result = await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.counts.transcripts, 8);
    assert.equal(result.counts.noProject, 1, 'the unrelated folder is not recorded');
    assert.equal(result.counts.sessionsFound, 7);
    assert.equal(result.counts.recorded, 3, JSON.stringify(result.counts));
    assert.equal(result.counts.skippedOrbitLaunched, 2, 'prompt-file row 501 and archived #77 are tied to queue rows');
    assert.equal(result.counts.skippedOrbitLaunchedUnmatched, 1);
    assert.equal(result.counts.skippedSubagent, 1);
    assert.ok(result.counts.secretsRedacted >= 4);

    const rows = listWatchedSessions(db, { project: 'demo', limit: 10 }).rows;
    assert.deepEqual(rows.map((row) => row.session_id).sort(), [fixture.ids.human, fixture.ids.worktree, fixture.ids.codexHuman].sort());
    for (const id of [fixture.ids.orbitRun, fixture.ids.orbitUnmatched, fixture.ids.orbitContract, fixture.ids.codexSubagent, fixture.ids.unrelated]) {
      assert.equal(rows.some((row) => row.session_id === id), false, `${id} must not be recorded`);
    }

    const human = rows.find((row) => row.session_id === fixture.ids.human);
    assert.equal(human.harness, 'claude-code');
    assert.equal(human.started_at, '2026-11-20T10:00:00.000Z');
    assert.equal(human.ended_at, '2026-11-20T10:05:00.000Z');
    assert.equal(human.model, 'claude-opus-5-5');
    assert.equal(human.entrypoint, 'claude-desktop');
    assert.equal(human.title, 'Fix the login refresh flow');
    assert.equal(human.final_summary, 'Fixed the refresh rotation in src/auth.js; tests pass.');
    assert.deepEqual(JSON.parse(human.files_json), ['src/auth.js', 'src/refresh.js']);
    const prompts = JSON.parse(human.prompts_json);
    assert.equal(human.prompt_count, 3, 'meta, tool results and task notifications are not user prompts');
    assert.match(prompts[0], /^Fix the login refresh token bug in src\/auth\.js\. My token is \[REDACTED/);
    assert.ok(prompts.every((text) => text.length <= WATCHED_SESSION_PROMPT_CHARS));
    assert.ok(human.secrets_redacted >= 4);

    const worktree = rows.find((row) => row.session_id === fixture.ids.worktree);
    assert.equal(worktree.final_summary, '[REDACTED:private-key]', 'a private key is withheld whole');
    assert.equal(worktree.entrypoint, 'cli');

    const codex = rows.find((row) => row.session_id === fixture.ids.codexHuman);
    assert.equal(codex.harness, 'codex');
    assert.equal(codex.model, 'gpt-6.2-sol');
    assert.equal(codex.entrypoint, 'Codex Desktop');
    assert.deepEqual(JSON.parse(codex.prompts_json), ['Add retry backoff to the webhook sender'], 'AGENTS.md and environment preambles are not user prompts');
    assert.equal(codex.final_summary, 'Added exponential retry backoff to the webhook sender.');
    assert.deepEqual(JSON.parse(codex.files_json), ['webhook.js']);

    const stored = dumpStore(db);
    for (const secret of [FAKE_GITHUB, FAKE_AWS, FAKE_SLACK, FAKE_ENV_VALUE, KEY_BODY, KEY_HEADER]) {
      assert.equal(stored.includes(secret), false, `secret reached the store: ${secret.slice(0, 6)}`);
    }
    for (const marker of [TOOL_OUTPUT_MARKER, INTERMEDIATE_MARKER, 'hidden reasoning', 'Sidechain chatter', 'lots of rules']) {
      assert.equal(stored.includes(marker), false, `transcript content was copied: ${marker}`);
    }
  } finally {
    db.close();
  }
});

test('#8613 rescans skip unchanged transcripts, refresh grown ones, and dryRun writes nothing', async () => {
  const fixture = buildFixture();
  const preview = queueDb();
  try {
    const dry = await scanWatchedSessions({ db: preview, config: fixture.config, roots: fixture.roots, dryRun: true });
    assert.equal(dry.counts.recorded, 3);
    assert.equal(preview.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('watched_sessions', 'watched_session_sources')").get().c, 0);
  } finally {
    preview.close();
  }
  const db = queueDb();
  try {
    await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots });
    const again = await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots });
    assert.equal(again.counts.unchanged, 8, JSON.stringify(again.counts));
    assert.equal(again.counts.recorded + again.counts.updated, 0);
    appendFileSync(fixture.humanFile, `${JSON.stringify(claudeUser(fixture.ids.human, fixture.project, '2026-11-20T11:00:00.000Z', 'One more thing: document the refresh flow', { origin: { kind: 'human' } }))}\n`);
    const grown = await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots });
    assert.equal(grown.counts.updated, 1);
    assert.equal(grown.counts.unchanged, 7);
    const human = listWatchedSessions(db, { project: 'demo', search: 'document' }).rows[0];
    assert.equal(human.session_id, fixture.ids.human);
    assert.equal(human.ended_at, '2026-11-20T11:00:00.000Z');
    assert.equal(human.prompt_count, 4);
    // A project scan is limited to its project.
    const unknown = await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots, project: 'nope' });
    assert.equal(unknown.outcome, 'unknown_project');
  } finally {
    db.close();
  }
});

test('#8613 recorded sessions are found through orbit_timeline_list and orbit_findings_search', async () => {
  const fixture = buildFixture();
  const db = queueDb();
  try {
    await scanWatchedSessions({ db, config: fixture.config, roots: fixture.roots });
    const sources = {
      readTimeline: () => ({ events: [{ id: 'p1', type: 'prompt', ts: '2026-11-25T00:00:00.000Z', project: 'demo', promptNumber: '9' }], cached: false }),
      readWatchedSessions: ({ project, search, limit }) => {
        const read = listWatchedSessions(db, { project, search, limit });
        return { total: read.total, events: read.rows.map((row) => watchedSessionEvent(row)) };
      },
    };
    const category = createAppReadToolCategory({ sources });
    const body = async (args, context = PROJECT_AGENT('demo')) => JSON.parse((await category.execute('orbit_timeline_list', args, context)).content[0].text);

    const sessions = await body({ type: 'session' });
    assert.equal(sessions.ok, true, JSON.stringify(sessions).slice(0, 400));
    assert.equal(sessions.matched, 3);
    assert.equal(sessions.events[0].sessionId, fixture.ids.codexHuman, 'newest first');
    assert.equal(sessions.events[0].label, 'Recorded from a Codex session Orbit did not run');

    const found = await body({ search: 'refresh token' });
    assert.equal(found.matched, 1);
    const event = found.events[0];
    assert.equal(event.type, 'session');
    assert.equal(event.sessionId, fixture.ids.human, 'the session id survives payload redaction');
    assert.equal(event.id, `session-claude-code-${fixture.ids.human.replace(/-/g, '').slice(0, 12)}`, 'the event id survives payload redaction');
    assert.equal(event.startedAt, '2026-11-20T10:00:00.000Z');
    assert.equal(event.harness, 'claude-code');
    assert.ok(event.prompts.length >= 1);
    assert.equal(JSON.stringify(found).includes(FAKE_GITHUB), false);

    const merged = await body({});
    assert.deepEqual(merged.events.map((item) => item.type), ['prompt', 'session', 'session', 'session']);
    const mismatch = await body({ type: 'session', project: 'demo' }, PROJECT_AGENT('elsewhere'));
    assert.equal(mismatch.code, 'project_scope_mismatch');
    assert.equal((await body({ type: 'deploy', search: 'x' })).code, 'invalid_search');

    const direct = watchedSessionsForFindingsSearch(db, { project: 'demo', query: 'what did we do about the webhook retry backoff' });
    assert.equal(direct.total, 1);
    assert.equal(direct.sessions[0].sessionId, fixture.ids.codexHuman);

    const findings = createFindingsToolCategory({ getDb: () => db, getProject: (slug) => (slug === 'demo' ? { slug } : null), readProjectHead: () => 'a'.repeat(40) });
    const searched = JSON.parse((await findings.execute('orbit_findings_search', { query: 'webhook retry backoff' }, {
      sessionProjectSlug: 'demo',
      mcpSessionId: 's1',
      options: { authenticatedTokenId: 't1', authorization: { authority: 'project-agent', credentialKind: 'project-token', requestedProject: 'demo' } },
    })).content[0].text);
    assert.deepEqual(searched.findings, []);
    assert.equal(searched.sessionsMatched, 1);
    assert.equal(searched.sessions[0].sessionId, fixture.ids.codexHuman);
    assert.equal(searched.sessions[0].startedAt, '2026-11-24T08:00:00.000Z');
  } finally {
    db.close();
  }
});

test('#8613 orbit_watch_sessions_scan respects project scope and reports without transcripts', async () => {
  const fixture = buildFixture();
  const db = queueDb();
  try {
    const calls = [];
    const startScan = (options) => {
      calls.push(options);
      return { started: true, alreadyRunning: false, promise: scanWatchedSessions({ ...options, roots: fixture.roots }) };
    };
    const category = createWatchSessionsToolCategory({ getDb: () => db, loadConfig: () => fixture.config, startScan });
    const mismatch = JSON.parse((await category.execute('orbit_watch_sessions_scan', { project: 'demo' }, PROJECT_AGENT('other'))).content[0].text);
    assert.equal(mismatch.code, 'project_scope_mismatch');
    assert.equal(calls.length, 0);
    const res = await category.execute('orbit_watch_sessions_scan', {}, PROJECT_AGENT('demo'));
    const body = JSON.parse(res.content[0].text);
    assert.equal(calls[0].project, 'demo', 'a project-scoped caller scans only its own project');
    assert.equal(body.ok, true);
    assert.equal(body.counts.recorded, 3);
    assert.equal(body.recordedTotal, 3);
    assert.equal(body.examples.length, 3);
    assert.equal(res.content[0].text.includes(FAKE_GITHUB), false);
    assert.equal(res.content[0].text.includes(TOOL_OUTPUT_MARKER), false);
  } finally {
    db.close();
  }
});

test('#8613 Orbit launch evidence only counts the opening of the first prompt', () => {
  assert.equal(orbitLaunchEvidence(['Read the complete task prompt from the absolute file path "C:\\p\\.orbit-tmp\\orbit-prompt-13328-98c8e58e-1cc5-47ea-8d47-e9ac4e8a0e9b.txt".']).queueRowId, 13328);
  assert.equal(orbitLaunchEvidence(['[ORBIT SYSTEM — read]\nAUTHORITATIVE PROMPT NUMBER: #8613.']).promptNumber, '8613');
  assert.equal(orbitLaunchEvidence(['Can you look at why this prompt failed?\n\n[ORBIT SYSTEM — read]\nAUTHORITATIVE PROMPT NUMBER: #8613.']), null);
  assert.equal(orbitLaunchEvidence(['hello', 'Read the complete task prompt from the absolute file path "orbit-prompt-5-x.txt"']), null);
  const roots = defaultTranscriptRoots({ env: { CODEX_HOME: join(root, 'codex-home') }, home: join(root, 'h') });
  assert.deepEqual(roots.claude, [join(root, 'h', '.claude', 'projects')]);
  assert.deepEqual(roots.codex, [join(root, 'codex-home', 'sessions'), join(root, 'h', '.codex', 'sessions')]);
});

test('#8613 wiring: MCP schema, effect classes, timeline source and the reused hourly scheduler', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const mcp = read('src/mcp-server.js');
  assert.match(mcp, /name: 'orbit_watch_sessions_scan',/);
  assert.match(mcp, /createWatchSessionsToolCategory\(\{ log \}\)/);
  assert.match(mcp, /enum: \['prompt', 'deploy', 'coordinator', 'qa', 'commit', 'session'\]/);
  assert.match(mcp, /name === 'orbit_watch_sessions_scan' \? 600_000 :/);
  assert.ok(MCP_WRITE_TOOL_NAMES.has('orbit_watch_sessions_scan'));
  assert.match(MCP_AMBIGUOUS_WRITE_REASONS.orbit_watch_sessions_scan, /only reads the transcripts/);
  assert.equal(classifyMcpRepositoryEffect('orbit_watch_sessions_scan', { dryRun: true })?.effect ?? classifyMcpRepositoryEffect('orbit_watch_sessions_scan', { dryRun: true }), REPO_EFFECT_READ_ONLY);
  assert.equal(classifyMcpRepositoryEffect('orbit_watch_sessions_scan', {})?.effect ?? classifyMcpRepositoryEffect('orbit_watch_sessions_scan', {}), REPO_EFFECT_CONTROL_PLANE_WRITE);
  const server = read('src/server.js');
  assert.match(server, /readWatchedSessions: \(\{ project = null, search = '', limit = 30 \} = \{\}\) => \{/);
  // Hosted by the existing hourly reference-curation wake-up and the
  // background-maintenance I/O lane; no timer of its own.
  assert.match(server, /_ioGovernor\.run\('watchSessions\.scan'[\s\S]{0,700}lane: BACKGROUND_MAINTENANCE_IO_LANE/);
  assert.match(server, /_runGovernedWatchSessionsScan\('periodic'\)[^\n]*\n\s*_runGovernedReferenceCuration\('periodic'\)/);
  assert.equal((server.match(/_runGovernedWatchSessionsScan\(/g) || []).length, 2, 'only the startup and hourly calls');
  assert.equal(/setInterval\([^)]*[Ww]atchSessions/.test(server), false);
});


test('outside-folder attribution requires three tool signals and a clear majority across both Windows roots', async () => {
  const matcher = createProjectMatcher([
    { slug: 'alpha', path: 'C:/Sivants Projects/Alpha' },
    { slug: 'beta', path: 'D:/Beta' },
  ], { pathCache: { key: async value => value.replace(/\\/g, '/').toLowerCase() }, mainCheckout: async () => null });
  const path = value => ({ paths: [value] });
  const alpha = [path('D:/Alpha/src/a.js'), path('C:/Sivants Projects/Alpha/src/b.js'), { paths: [], project: 'alpha' }];
  assert.equal((await matcher.attribute([...alpha, path('D:/Beta/a')])).slug, 'alpha');
  assert.equal(await matcher.attribute(alpha.slice(0, 2)), null);
  assert.equal(await matcher.attribute([...alpha, ...Array(3).fill(path('D:/Beta/a'))]), null);
  assert.equal(await matcher.attribute([]), null);
  assert.equal(await matcher.attribute([...alpha, ...Array(6).fill(path('D:/Unregistered/src/a.js'))]), null);
  assert.equal((await matcher.match('D:/Alpha/src')).slug, 'alpha');
  assert.equal((await matcher.match('C:/Sivants Projects/Beta')).slug, 'beta');
});

test('outside-folder transcripts are re-evaluated, skip launched and child sessions, and capture after stability only', async () => {
  const fixture = buildFixture();
  const db = queueDb();
  const { runWikiAutoCapture } = await import('../src/project-findings-auto-capture.js');
  const id = randomUUID();
  const file = join(fixture.roots.codex[0], 'rollout-outside.jsonl');
  const make = (sid, prompt, subagent = false) => [
    { type: 'session_meta', payload: { id: sid, cwd: fixture.home, thread_source: subagent ? 'subagent' : 'user' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    ...Array.from({ length: 3 }, (_, i) => ({ type: 'response_item', payload: { type: 'function_call', name: 'read', arguments: JSON.stringify({ file_path: join(fixture.project, 'src', `file${i}.js`) }) } })),
    { type: 'response_item', payload: { type: 'function_call_output', output: '[master abcdef0] Tool-only content must not reach the generator.' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'The SDK fails without src/a.js.' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Another lesson in src/b.js.' } },
  ];
  jsonl(file, make(id, 'Fix SDK'));
  const stat = statSync(file);
  const sourceKey = `codex:${process.platform === 'win32' ? file.toLowerCase() : file}`;
  recordWatchedSessionSource(db, { sourceKey, harness: 'codex', sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs, outcome: 'no_project:old-fingerprint' });
  jsonl(join(fixture.roots.codex[0], 'rollout-child.jsonl'), make(randomUUID(), 'child', true));
  jsonl(join(fixture.roots.codex[0], 'rollout-queued.jsonl'), make(randomUUID(), 'Read orbit-prompt-501-12345678.txt'));
  const calls = [];
  const options = { db, config: fixture.config, roots: fixture.roots, examples: 20, capture: session => runWikiAutoCapture(db, {
    session, row: { project: session.project, id: null }, projects: fixture.config.projects,
    generate: async input => { if (session.sessionId === id) calls.push(input); return { findings: [] }; },
    resolveCommit: async (_root, hash) => hash === 'abcdef0' ? 'abcdef0' + '0'.repeat(33) : null,
  }) };
  try {
    const first = await scanWatchedSessions(options);
    assert.equal(first.examples.find(row => row.sessionId === id).attribution, 'tool_calls');
    assert.equal(first.counts.skippedSubagent, 2);
    assert.equal(first.counts.skippedOrbitLaunched, 3);
    assert.equal(calls.length, 0);
    await scanWatchedSessions(options);
    assert.equal(calls.length, 1);
    assert.match(calls[0].summary, /src\/a.js/);
    assert.match(calls[0].summary, /src\/b.js/);
    assert.equal(calls[0].commit, 'abcdef0' + '0'.repeat(33));
    assert.doesNotMatch(calls[0].summary, /Tool-only content/);
    await scanWatchedSessions(options);
    assert.equal(calls.length, 1);
    appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Grew with third lesson.' } }) + '\n');
    await scanWatchedSessions(options);
    assert.equal(calls.length, 1);
    await scanWatchedSessions(options);
    assert.equal(calls.length, 2);
    assert.match(calls[1].summary, /third lesson/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_tool_calls WHERE session_id=? AND run_id IS NULL AND runner=?').get(id, 'auto-capture').n, 2);
  } finally { db.close(); }
});

test('near-miss findings add returns all corrections and rejects all invalid fields together', async () => {
  const fixture = buildFixture();
  const db = queueDb();
  const category = createFindingsToolCategory({ getDb: () => db, getProject: slug => fixture.config.projects[slug], getAllProjects: () => fixture.config.projects, readProjectHead: async () => null, readRunHead: async () => null });
  try {
    const corrected = normalizeFindingsAdd(JSON.stringify({ assertion: 'The SDK requires a file.', kind: 'bug', evidence: 'src/a.js' }));
    assert.equal(corrected.corrections.length, 6);
    assert.deepEqual(corrected.findings[0], { assertion: 'The SDK requires a file.', kind: 'issue', scope: 'project', evidence: [{ path: 'src/a.js' }] });
    const accepted = await category.execute('orbit_findings_add', { run_id: 501, findings: JSON.stringify({ assertion: 'The SDK requires a file.', kind: 'bug', evidence: 'src/a.js' }) }, PROJECT_AGENT('demo'));
    assert.ok(!accepted.isError, accepted.content[0].text);
    assert.equal(JSON.parse(accepted.content[0].text).corrections.length, 6);
    const result = await category.execute('orbit_findings_add', { run_id: 501, findings: [{ assertion: '', kind: 'unknown', scope: 'bad', evidence: [] }, { assertion: '', kind: 'bad', evidence: [] }] }, PROJECT_AGENT('demo'));
    const payload = JSON.parse(result.content[0].text);
    assert.ok(result.isError);
    assert.ok(payload.problems.length >= 7, JSON.stringify(payload));
    assert.ok(payload.example.evidence.length);
  } finally { db.close(); }
});
