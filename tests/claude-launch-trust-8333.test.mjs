// #8333 — Orbit runs never show Claude's folder-trust or MCP-approval prompts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { ensureAgentTrust, CLAUDE_MCP_APPROVAL_REQUIRED } from '../src/agent-pretrust.js';
import { writeClaudeProjectMcpConfig } from '../src/claude-project-mcp-config.js';
import {
  CLAUDE_APPROVAL_WAITING_PREFIX,
  createIncrementalPtyScanner,
  detectClaudeApprovalPrompt,
} from '../src/pty-stream-scan-core.js';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';

const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const key = path => realpathSync.native(path).replaceAll('\\', '/');

// A registered repository with an Orbit dependency-pool slot (a linked Git
// worktree carrying the pool owner marker), a user home with ~/.claude.json,
// and Orbit's isolated CLAUDE_CONFIG_DIR.
function fixture(t, { rootTrustedByUser = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-claude-trust-8333-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const isolated = join(dir, 'orbit', 'claude-spawn-config');
  const root = join(dir, 'repo');
  const slot = join(root, '.worktrees', 'dependency-pool', 'slot-1');
  for (const path of [home, isolated, root]) mkdirSync(path, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  git('worktree', 'add', '-q', '-b', 'run-fixture', slot);
  json(join(slot, POOL_OWNER_MARKER), { schemaVersion: 1, queueRowId: 8333, runToken: 'fixture-token', slotId: 1 });
  json(join(home, '.claude.json'), {
    retained: 'user',
    projects: rootTrustedByUser ? { [key(root)]: { hasTrustDialogAccepted: true } } : {},
  });
  return { home, isolated, root, slot, isolatedFile: join(isolated, '.claude.json'), homeFile: join(home, '.claude.json') };
}

// Orbit's own managed "orbit" entry, written by the real writer at the
// registered root (where Orbit's session bootstrap writes it).
async function orbitManagedMcp(dir, mode = 'enabled') {
  const result = await writeClaudeProjectMcpConfig({
    projectRoot: dir, mode, endpoint: 'http://127.0.0.1:9999/mcp-v2', credential: 'fixture-token', projectSlug: 'fixture',
  });
  assert.equal(result.ok, true, result.reason);
}

function addUserServer(dir, name = 'personal') {
  const path = join(dir, '.mcp.json');
  const config = existsSync(path) ? read(path) : { mcpServers: {} };
  config.mcpServers[name] = { command: 'personal-server' };
  json(path, config);
}

const launch = (f, overrides = {}) => ensureAgentTrust('claude', f.slot, {
  homeDir: f.home, projectRoot: f.root, configDir: f.isolated, ...overrides,
});

test('isolation on: pool-slot trust and Orbit MCP approval land in the isolated .claude.json, ~/.claude.json untouched', async t => {
  const f = fixture(t);
  await orbitManagedMcp(f.root);
  const homeBefore = readFileSync(f.homeFile, 'utf8');
  const result = await launch(f);
  const data = read(f.isolatedFile);
  const slotEntry = data.projects[key(f.slot)];
  assert.equal(slotEntry.hasTrustDialogAccepted, true);
  assert.equal(slotEntry.hasCompletedProjectOnboarding, true);
  assert.deepEqual(slotEntry.enabledMcpjsonServers, ['orbit']);
  // The user already trusted the registered root in ~/.claude.json, so that
  // trust is copied into the config the run reads; no MCP approval rides along.
  assert.equal(data.projects[key(f.root)].hasTrustDialogAccepted, true);
  assert.equal(data.projects[key(f.root)].enabledMcpjsonServers, undefined);
  assert.equal(data.hasCompletedOnboarding, true);
  assert.equal(readFileSync(f.homeFile, 'utf8'), homeBefore, '~/.claude.json must not be written when CLAUDE_CONFIG_DIR is set');
  assert.equal(result.key, key(f.slot));
  assert.equal(result.root, 'copied-user-trust');
  assert.equal(result.orbitMcp, 'approved');
  assert.equal(result.configFile, f.isolatedFile);
});

test('isolation on: the registered root is never trusted on the user\'s behalf', async t => {
  const f = fixture(t, { rootTrustedByUser: false });
  await orbitManagedMcp(f.root);
  const result = await launch(f);
  const data = read(f.isolatedFile);
  assert.equal(data.projects[key(f.slot)].hasTrustDialogAccepted, true);
  assert.equal(data.projects[key(f.root)], undefined);
  assert.equal(result.root, 'skipped-not-trusted-by-user');
  // A run in the untrusted root itself is refused; the launch falls back to
  // headless, which never shows Claude's folder-trust screen.
  await assert.rejects(ensureAgentTrust('claude', f.root, { homeDir: f.home, projectRoot: f.root, configDir: f.isolated }),
    /has not been trusted in Claude yet/);
});

test('a user-defined .mcp.json server is never approved; it raises the approval card error instead', async t => {
  const f = fixture(t);
  await orbitManagedMcp(f.root);
  addUserServer(f.root, 'personal');
  await assert.rejects(launch(f), error => {
    assert.equal(error.code, CLAUDE_MCP_APPROVAL_REQUIRED);
    assert.match(error.message, /Orbit did not set up: personal\./);
    assert.match(error.message, /enabledMcpjsonServers/);
    return true;
  });
  assert.equal(existsSync(f.isolatedFile), false, 'nothing is written before the user decides');
  // The user's own decision in the project's settings lets the run continue;
  // Orbit still approves only its own server.
  mkdirSync(join(f.slot, '.claude'), { recursive: true });
  json(join(f.slot, '.claude', 'settings.json'), { disabledMcpjsonServers: ['personal'] });
  await launch(f);
  const slotEntry = read(f.isolatedFile).projects[key(f.slot)];
  assert.deepEqual(slotEntry.enabledMcpjsonServers, ['orbit']);
  assert.equal(slotEntry.disabledMcpjsonServers, undefined);
});

test('a user-authored "orbit" entry is not Orbit\'s and is never approved by name', async t => {
  const f = fixture(t);
  await orbitManagedMcp(f.root);
  const config = read(join(f.root, '.mcp.json'));
  config.mcpServers.orbit.url = 'https://user.example.invalid/mcp';
  json(join(f.root, '.mcp.json'), config);
  await assert.rejects(launch(f), error => error.code === CLAUDE_MCP_APPROVAL_REQUIRED && /: orbit\./.test(error.message));
  // The nearest .mcp.json wins: a run folder's own user "orbit" shadows Orbit's root entry.
  const g = fixture(t);
  await orbitManagedMcp(g.root);
  json(join(g.slot, '.mcp.json'), { mcpServers: { orbit: { command: 'users-own-orbit' } } });
  await assert.rejects(launch(g), error => error.code === CLAUDE_MCP_APPROVAL_REQUIRED);
});

test('Orbit-disabled orbit entry is declined for the run folder, not approved', async t => {
  const f = fixture(t);
  await orbitManagedMcp(f.root, 'disabled');
  const result = await launch(f);
  const slotEntry = read(f.isolatedFile).projects[key(f.slot)];
  assert.deepEqual(slotEntry.disabledMcpjsonServers, ['orbit']);
  assert.equal(slotEntry.enabledMcpjsonServers, undefined);
  assert.equal(result.orbitMcp, 'disabled');
});

test('isolation off: ~/.claude.json behaves as today (run folder and root seeded) plus Orbit MCP approval', async t => {
  const f = fixture(t, { rootTrustedByUser: false });
  await orbitManagedMcp(f.root);
  const result = await launch(f, { configDir: null });
  const data = read(f.homeFile);
  assert.equal(data.retained, 'user');
  assert.equal(data.projects[key(f.slot)].hasTrustDialogAccepted, true);
  assert.deepEqual(data.projects[key(f.slot)].enabledMcpjsonServers, ['orbit']);
  assert.equal(data.projects[key(f.root)].hasTrustDialogAccepted, true);
  assert.equal(existsSync(f.isolatedFile), false);
  assert.equal(result.configFile, f.homeFile);
  // Plain ensureAgentTrust (no launch context) is unchanged.
  const plain = await ensureAgentTrust('claude', f.slot, { homeDir: f.home });
  assert.equal(plain.status, 'already_trusted');
});

test('only Orbit-managed run folders are trusted', async t => {
  const f = fixture(t);
  rmSync(join(f.slot, POOL_OWNER_MARKER));
  await assert.rejects(launch(f), /not an Orbit-managed run folder/);
  const stray = mkdtempSync(join(tmpdir(), 'orbit-claude-trust-stray-'));
  t.after(() => rmSync(stray, { recursive: true, force: true }));
  await assert.rejects(ensureAgentTrust('claude', stray, { homeDir: f.home, projectRoot: f.root, configDir: f.isolated }),
    /not an exact worktree/);
  assert.equal(existsSync(f.isolatedFile), false);
});

test('the launch logs the line that proves seeding for the run path', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /\[spawn-trust\] \$\{slug\} q\$\{row\.id\}: claude launch trust seeded run="\$\{_claudeTrust\?\.key\}" root=\$\{_claudeTrust\?\.root\} orbitMcp=\$\{_claudeTrust\?\.orbitMcp\} config="\$\{_claudeTrust\?\.configFile\}"/);
  assert.match(source, /ensureAgentTrust\('claude', _canonicalRoot, \{\s*projectRoot, configDir: _claudeSpawnEnv\.CLAUDE_CONFIG_DIR \|\| null,/);
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /seedSpawnTrust/);
});

// Screens as Claude Code 2.1.293 paints them (plus the older trust title).
const SCREENS = {
  trust: 'Accessing workspace:\n\nC:\\Users\\emma\\proj\n\nQuick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what\'s in this folder first.\n\n❯ 1. Yes, I trust this folder\n  2. No, exit\n\nEnter to confirm · Esc to cancel\n',
  legacyTrust: 'Do you trust the files in this folder?\n\nC:\\Users\\emma\\proj\n\n❯ 1. Yes, proceed\n  2. No, exit\n',
  mcp: '╭──────────╮\n│ New MCP server found in this project: orbit │\n│ ❯ Use this MCP server\n│   Use this and all future MCP servers in this project\n│   Continue without using this MCP server\n',
  mcpMany: '3 new MCP servers found in this project\nSelect any you wish to enable.\n ◯ orbit\n ◯ personal\n',
};

for (const [name, screen] of Object.entries(SCREENS)) {
  test(`backstop: Claude's ${name} screen in the PTY produces the waiting card for the live terminal`, () => {
    const scanner = createIncrementalPtyScanner({ sessionId: 'claude-session', agentLabel: 'claude' });
    const split = Math.floor(screen.length / 2);
    const first = scanner.push(`\x1b[2J${screen.slice(0, split)}`, 1);
    const events = [...first, ...scanner.push(screen.slice(split), 2)];
    const questions = events.filter(e => e.metadata?.kind === 'question');
    assert.ok(questions.length >= 1, 'a question marker is emitted');
    const { question, source } = questions.at(-1).metadata;
    assert.equal(source, 'claude-native-approval');
    assert.ok(question.startsWith(`${CLAUDE_APPROVAL_WAITING_PREFIX} `), question);
    assert.equal(question.startsWith("Claude is waiting for a yes/no in this run's terminal: "), true);
    // No generic responder answers Claude's own screen behind the user's back.
    assert.equal(events.some(e => e.metadata?.kind === 'interactive_prompt'), false);
    assert.equal(events.some(e => e.metadata?.kind === 'turn_activity'), false);

    // The real park routine (sliced from server.js) moves the row to
    // awaiting_input with that question and announces it.
    const source_ = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    const start = source_.indexOf('      var _parkPtyAwaitingInput =');
    const end = source_.indexOf('      /**', start);
    const wrapped = {}, broadcasts = [];
    const entry = { exitCode: null, _ptyMode: true, _child: wrapped, queueRowId: 8333, pid: 42, slug: 'fixture' };
    const row = { id: 8333, project: 'fixture', status: 'running', owner_session_id: 'claude-session' };
    const context = vm.createContext({ wrapped, sessionId: 'claude-session', queueRowId: 8333,
      _lastAnsweredQuestion: null, activeCodeProcesses: new Map([['claude-session', entry]]), isProcessAlive: () => true,
      queueGetById: () => row, queueMarkAwaitingInput: (_id, q) => { row.status = 'awaiting_input'; row.needs_input_question = q; },
      broadcastDeployEvent: e => broadcasts.push(e), log() {}, question,
    });
    vm.runInContext(`${source_.slice(start, end)}; _parkPtyAwaitingInput(question, null, 'claude-native-approval');`, context);
    assert.equal(row.status, 'awaiting_input');
    assert.equal(row.needs_input_question, question);
    assert.ok(broadcasts.some(e => e.type === 'needs-input' && e.question === question && e.source === 'claude-native-approval'));

    // The card projection offers the button that opens this run's terminal.
    const dom = new JSDOM('', { runScripts: 'outside-only' });
    try {
      dom.window.eval(readFileSync(new URL('../src/modules/needs-input-notification.js', import.meta.url), 'utf8'));
      const projection = dom.window.orbitNeedsInputNotification.projectNeedsInputNotification(row);
      assert.equal(projection.question, question);
      assert.equal(projection.action.type, 'open-cli');
      assert.equal(projection.action.sessionId, 'claude-session');
    } finally { dom.window.close(); }
  });
}

test('backstop does not fire on an agent merely talking about the prompts', () => {
  for (const prose of [
    'I will make sure Claude never asks "Do you trust this folder?" again.',
    'Would you like to restart the MCP servers?',
    'Quick safety check: Is this a project you created or one you trust? — that dialog is what blocked the run.',
    'The New MCP server found in this project: orbit dialog appears when approval is missing.',
  ]) {
    assert.equal(detectClaudeApprovalPrompt(prose), null, prose);
    const scanner = createIncrementalPtyScanner({ sessionId: 's', agentLabel: 'claude' });
    const events = scanner.push(`${prose}\n`, 1);
    assert.equal(events.some(e => e.metadata?.source === 'claude-native-approval'), false, prose);
  }
  // Scoped to Claude: another runner's identical bytes are not Claude's screen.
  const other = createIncrementalPtyScanner({ sessionId: 's', agentLabel: 'codex' });
  assert.equal(other.push(SCREENS.mcp, 1).some(e => e.metadata?.source === 'claude-native-approval'), false);
});

test('the desktop notification states the waiting question verbatim', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /projection\.question\.startsWith\("Claude is waiting for a yes\/no in this run's terminal:"\)/);
});
