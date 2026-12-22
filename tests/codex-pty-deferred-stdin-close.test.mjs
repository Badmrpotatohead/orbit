// Codex interactive-PTY stdin-close orchestrator (#4682 'deferred', superseded
// by the 'never' default): on a PTY child, stdin.end() types a Ctrl-D into the
// TUI and Codex quits whenever it processes that keystroke — so the default is
// to never send it and let the parked/completion-report teardown own termination.
//
// Two layers:
//  1. Behavioural unit tests of createCodexPtyStdinCloser (all three modes,
//     idempotency, timer lifecycle, "deferred mode never leaves stdin open past grace").
//  2. Source-structure assertions that every interactive positional-prompt PTY
//     keeps its input channel open, while headless close timing is unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-codex-deferred-stdin-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const server = await import('../src/server.js');
const { createCodexPtyStdinCloser, CODEX_PTY_STDIN_GRACE_MS } = server;

// A controllable timer harness: capture the scheduled callback so tests fire it
// deterministically instead of waiting real wall-clock milliseconds.
function timerHarness() {
  const scheduled = [];
  let cleared = 0;
  return {
    setTimeoutFn(fn) { const h = { fn }; scheduled.push(h); return h; },
    clearTimeoutFn(h) { if (h) { cleared += 1; h.fn = null; } },
    fireAll() { for (const h of scheduled) { const fn = h.fn; h.fn = null; if (fn) fn(); } },
    get pending() { return scheduled.filter((h) => h.fn).length; },
    get cleared() { return cleared; },
  };
}

test('grace constant defaults to ~60s and is a positive integer', () => {
  assert.equal(typeof CODEX_PTY_STDIN_GRACE_MS, 'number');
  assert.ok(Number.isInteger(CODEX_PTY_STDIN_GRACE_MS));
  assert.ok(CODEX_PTY_STDIN_GRACE_MS >= 60000, 'grace should be large enough to cover model-load and MCP startup');
});

test("mode 'never' — no Ctrl-D is ever sent: spawn, first turn, and timers are all inert", () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    mode: 'never',
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  assert.equal(closer.mode, 'never');
  closer.onSpawn();
  assert.equal(closes, 0);
  assert.equal(closer.closed, false);
  assert.equal(closer.hasPendingTimer(), false, "'never' must not arm a grace timer");
  closer.onFirstTurn();
  assert.equal(closes, 0);
  assert.equal(closer.closed, false);
  assert.equal(closer.reason, null);
  h.fireAll();
  assert.equal(closes, 0, "'never' must not close stdin under any event");
  closer.onChildDone();
  assert.equal(closes, 0);
});

test("mode option overrides legacy deferEnabled; invalid mode falls back to deferEnabled mapping", () => {
  assert.equal(createCodexPtyStdinCloser({ mode: 'never', deferEnabled: true, closeStdin: () => {} }).mode, 'never');
  assert.equal(createCodexPtyStdinCloser({ mode: 'on-spawn', deferEnabled: true, closeStdin: () => {} }).mode, 'on-spawn');
  assert.equal(createCodexPtyStdinCloser({ mode: 'bogus', deferEnabled: true, closeStdin: () => {} }).mode, 'deferred');
  assert.equal(createCodexPtyStdinCloser({ mode: 'bogus', deferEnabled: false, closeStdin: () => {} }).mode, 'on-spawn');
});

test('flag OFF — legacy close-on-spawn, byte-for-byte in effect', () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    deferEnabled: false,
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  assert.equal(closer.mode, 'on-spawn');
  // spawn closes immediately, no timer is ever scheduled.
  closer.onSpawn();
  assert.equal(closes, 1);
  assert.equal(closer.closed, true);
  assert.equal(closer.reason, 'spawn');
  assert.equal(closer.closeCount, 1);
  assert.equal(h.pending, 0, 'legacy mode must not arm a grace timer');
  // first-turn is a no-op once already closed on spawn.
  closer.onFirstTurn();
  assert.equal(closes, 1);
  assert.equal(closer.closeCount, 1);
});

test('flag ON — defers on spawn, closes on first turn', () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    deferEnabled: true,
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  assert.equal(closer.mode, 'deferred');
  closer.onSpawn();
  // NOT closed yet — the whole point is to survive model-load.
  assert.equal(closes, 0);
  assert.equal(closer.closed, false);
  assert.equal(closer.hasPendingTimer(), true);
  // first turn arrives before grace → close now, cancel timer.
  closer.onFirstTurn();
  assert.equal(closes, 1);
  assert.equal(closer.reason, 'first-turn');
  assert.equal(closer.closeCount, 1);
  assert.equal(closer.hasPendingTimer(), false, 'grace timer must be cleared on close');
  assert.ok(h.cleared >= 1, 'clearTimeout must be called when first turn wins');
  // A late grace callback must not double-close.
  h.fireAll();
  assert.equal(closes, 1);
  assert.equal(closer.closeCount, 1);
});

test('flag ON — grace timeout closes stdin when first turn never comes', () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    deferEnabled: true,
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  closer.onSpawn();
  assert.equal(closes, 0);
  // Model never reaches a first turn; grace fires.
  h.fireAll();
  assert.equal(closes, 1, 'grace timeout must close stdin — never left open');
  assert.equal(closer.closed, true);
  assert.equal(closer.reason, 'grace-timeout');
  assert.equal(closer.closeCount, 1);
  assert.equal(closer.hasPendingTimer(), false);
  // A first turn arriving after grace already closed is a no-op.
  closer.onFirstTurn();
  assert.equal(closes, 1);
});

test('flag ON — idempotent: first turn + grace cannot double-close or double-record', () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    deferEnabled: true,
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  closer.onSpawn();
  closer.onFirstTurn();
  closer.onFirstTurn();
  h.fireAll();
  assert.equal(closes, 1);
  assert.equal(closer.closeCount, 1);
  assert.equal(closer.reason, 'first-turn');
});

test('flag ON — child exit before first turn/grace cancels the timer (process death closes stdin)', () => {
  let closes = 0;
  const h = timerHarness();
  const closer = createCodexPtyStdinCloser({
    deferEnabled: true,
    graceMs: 10000,
    closeStdin: () => { closes += 1; },
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });
  closer.onSpawn();
  assert.equal(closer.hasPendingTimer(), true);
  // Child dies early — timer must be cancelled so it cannot fire against a dead child.
  closer.onChildDone();
  assert.equal(closer.hasPendingTimer(), false);
  assert.ok(h.cleared >= 1);
  // No explicit close needed: the dead process's stdin is already gone.
  h.fireAll();
  assert.equal(closes, 0);
});

// ── Source-structure guards ────────────────────────────────────────────────
const source = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
const spawnSource = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');

function extractFunctionSource(name) {
  const functionFileSource = name === '_spawnClaudeCodeImpl' ? spawnSource : source;
  const marker = `function ${name}`;
  const start = functionFileSource.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist`);
  const paramsStart = functionFileSource.indexOf('(', start);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let i = paramsStart; i < functionFileSource.length; i++) {
    const ch = functionFileSource[i];
    if (ch === '(') parenDepth++;
    if (ch === ')') parenDepth--;
    if (parenDepth === 0) { bodyStart = functionFileSource.indexOf('{', i); break; }
  }
  let depth = 0;
  for (let i = bodyStart; i < functionFileSource.length; i++) {
    const ch = functionFileSource[i];
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (depth === 0) return functionFileSource.slice(start, i + 1);
  }
  throw new Error(`could not extract ${name}`);
}

const impl = extractFunctionSource('_spawnClaudeCodeImpl');
const detectCodexFirstTurn = extractFunctionSource('_detectCodexFirstTurn');
const processExitHandler = extractFunctionSource('handleProcessExit');

test("Codex interactive PTY branch routes through the orchestrator, default mode 'never', env-overridable", () => {
  assert.match(impl, /ORBIT_CODEX_PTY_STDIN_CLOSE_MODE/);
  assert.match(impl, /ORBIT_CODEX_DEFER_STDIN_CLOSE/); // legacy rollback flag still honored
  assert.match(impl, /_codexPtyStdinCloser = createCodexPtyStdinCloser\(\{/);
  assert.match(impl, /mode: _codexStdinCloseMode/);
  assert.match(impl, /: \(_codexLegacyOnSpawn \? 'on-spawn' : 'never'\)/); // default resolves to 'never'
  assert.match(impl, /graceMs: CODEX_PTY_STDIN_GRACE_MS/);
  assert.match(impl, /_codexPtyStdinCloser\.onSpawn\(\);/);
  assert.match(impl, /if \(_codexPtyFirstTurnDetected\) _codexPtyStdinCloser\.onFirstTurn\(\);/);
  assert.doesNotMatch(impl, /child\.on\('spawn', \(\) => _codexPtyStdinCloser\.onSpawn\(\)\)/);
});

test('grace timer is cancelled on child exit/close/error for ChildProcess and PTY wrappers', () => {
  assert.match(impl, /typeof child\.once === 'function'/);
  assert.match(impl, /typeof child\.on === 'function'/);
  assert.match(impl, /_markCodexPtyChildDone/);
  assert.match(impl, /_bindCodexPtyDone\('exit'\)/);
  assert.match(impl, /_bindCodexPtyDone\('close'\)/);
  assert.match(impl, /_bindCodexPtyDone\('error'\)/);
  assert.doesNotMatch(impl, /child\.once\('exit', \(\) => _codexPtyStdinCloser\.onChildDone\(\)\)/);
});

test('first-turn detection fires the deferred close', () => {
  assert.match(impl, /_codexPtyStdinCloser\?\.onFirstTurn\(\)/);
});

test('first-turn detection ignores MCP startup status lines', () => {
  assert.match(detectCodexFirstTurn, /Starting MCP servers\|Booting MCP server\|MCP startup\|MCP client/);
  assert.match(detectCodexFirstTurn, /Working/);
  assert.match(detectCodexFirstTurn, /thinking/);
  assert.match(detectCodexFirstTurn, /tokens/);
  assert.doesNotMatch(detectCodexFirstTurn, /esc to interrupt\|thinking/);
  assert.doesNotMatch(detectCodexFirstTurn, /tool\|shell_command\|apply_patch\|update_plan/);
});

test('Claude and Antigravity positional-prompt PTYs keep stdin open for resumable input', () => {
  const branchStart = impl.indexOf('// Claude and Antigravity PTY prompts');
  const branchEnd = impl.indexOf('} else if (useAntigravity) {', branchStart);
  assert.notEqual(branchStart, -1);
  assert.notEqual(branchEnd, -1);
  const branch = impl.slice(branchStart, branchEnd);
  assert.match(branch, /Leave the PTY input channel open/);
  assert.match(branch, /stdin\.end\(\) on/);
  assert.doesNotMatch(branch, /child\.stdin\.end\(\)/);
});

test('deferred close is Codex-PTY-only — the useCodex branch no longer uses the bare legacy close-on-spawn line', () => {
  // Isolate the Codex-PTY branch (from its `if (useCodex) {` after `if (child._ptyMode) {`
  // up to the shared Claude/Antigravity PTY branch that follows it).
  const ptyBlockStart = impl.indexOf('if (child._ptyMode) {');
  assert.notEqual(ptyBlockStart, -1);
  const codexBranchStart = impl.indexOf('if (useCodex) {', ptyBlockStart);
  const sharedPtyBranchStart = impl.indexOf('// Claude and Antigravity PTY prompts', codexBranchStart);
  const codexBranch = impl.slice(codexBranchStart, sharedPtyBranchStart);
  assert.doesNotMatch(
    codexBranch,
    /child\.on\('spawn', \(\) => \{ try \{ child\.stdin\.end\(\); _markAgentStdinClosed\(\); \} catch \{ \/\* ignore \*\/ \} \}\);/,
    'Codex interactive PTY branch must defer, not close on spawn directly',
  );
  assert.match(codexBranch, /_codexPtyStdinCloser\.onSpawn\(\)/);
});

test('spawn trace carries first-output / first-turn / close-mode / close-reason in BOTH flag modes', () => {
  assert.match(processExitHandler, /firstOutputDetected: exitCtx\._agentFirstOutputSeen/);
  assert.match(processExitHandler, /stdinClosedBeforeFirstTurn: exitCtx\._agentStdinClosedBeforeFirstTurn/);
  assert.match(processExitHandler, /stdinClosedBeforeFirstOutput: exitCtx\._agentStdinClosedBeforeFirstOutput/);
  assert.match(processExitHandler, /stdinCloseMode: exitCtx\._codexPtyStdinCloser\?\.mode \?\? null/);
  assert.match(processExitHandler, /stdinCloseReason: exitCtx\._codexPtyStdinCloser\?\.reason \?\? null/);
  assert.match(impl, /_codexPtySpawnTrace\.stdinCloseMode = _codexPtyStdinCloser\.mode/);
});

test('bounded clean-bail retry gates are enabled', () => {
  assert.match(processExitHandler, /if \(_retryEligible && _attemptAfterThisBail <= CODEX_PTY_CLEAN_BAIL_MAX_RETRIES\)/);
  assert.match(processExitHandler, /if \(_retryEligible && _attemptAfterThisBail === CODEX_PTY_CLEAN_BAIL_MAX_RETRIES \+ 1/);
  assert.doesNotMatch(processExitHandler, /if \(false && _retryEligible/);
});
