#!/usr/bin/env node
// ============================================================
// Orbit — Agent Sessions direct-versus-embedded parity harness
// ============================================================
// Phase 0 section 5.3 evidence generator, and the source of the numeric budgets
// section 19.1 item 9 requires be recorded BEFORE production implementation.
//
// WHAT IT COMPARES. Two arms drive the SAME program through the SAME node-pty
// build on the same machine:
//
//   DIRECT   — bytes handed straight to `pty.write`, the way any terminal emulator
//              does it. This is the baseline the spec calls "the direct local CLI".
//   EMBEDDED — the identical bytes routed through `createInputBroker`, so every
//              frame pays for id minting, classification, the durable fence read,
//              the final authority fence and outcome settlement.
//
// The delta between the arms IS the cost of the governance layer. That is the
// number the non-waivable latency budget is about, and it is the only number a
// harness can honestly produce without also measuring the vendor's own CLI.
//
// WHY THE FIXTURES USE A SHELL RATHER THAN THE AGENT CLI. Two reasons, both
// deliberate:
//
//   1. The property under test is whether the EMBEDDED TERMINAL PATH degrades
//      relative to a direct one. That is a property of the terminal, not of any
//      particular child program, and a neutral program isolates it. Driving the
//      vendor CLI here would fold its model latency and network variance into a
//      measurement of Orbit's own overhead and make the result unusable.
//   2. audit-006 records the vendor-policy axis as unresolved, and running a
//      subscription-billed CLI thousands of times to produce a latency histogram
//      would spend a real person's quota to measure something it cannot tell us.
//
// The CLI-specific fixtures in spec 2.3 (the agent's own menus, permission
// prompts and full-screen modes) therefore remain OPEN in the manifest below and
// are explicitly reported as not-yet-measured, rather than quietly marked PASS.
//
// RUN IT:
//   node scripts/run-electron-node-script.mjs scripts/agent-sessions-parity-harness.mjs
// node-pty is built against Electron's ABI, so a plain `node` invocation will fail
// to load it; the wrapper above supplies the right binary.

import { execFileSync } from '../src/managed-child-process.js';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { mintSupervisorInstanceId, openInputEpochFence } from '../src/agent-sessions/input-fence.js';
import { createInputBroker, WRITE_OUTCOMES } from '../src/agent-sessions/input-broker.js';
import { _resetFrameRegistryForTests } from '../src/agent-sessions/frame-id.js';
import { AXES, NON_WAIVABLE_PARITY_CAPABILITIES } from '../src/agent-sessions/outcome-matrix.js';
import { runnerCredentialModel } from '../src/agent-config-isolation.js';
import { RECORDED_AXES } from '../src/agent-sessions/recorded-outcomes.js';
import { buildCapabilityGrant, fullAccessDisclosureLines } from '../src/agent-sessions/capability-grant.js';
import { resolveWorkspaceIdentity } from '../src/agent-sessions/workspace-identity.js';

const require = createRequire(import.meta.url);

// ── Predeclared numeric budgets (spec 19.1 item 9) ───────────
// Recorded BEFORE the run. A failure here may not be resolved by loosening these
// numbers: section 19.1 requires a new recorded product-risk decision for that.
export const PARITY_BUDGETS = Object.freeze({
  keyToPtyOverheadP50Ms: 0.5,
  keyToPtyOverheadP95Ms: 2.0,
  keyToPtyOverheadP99Ms: 5.0,
  sustainedKeyRateHz: 500,
  pasteThroughputKbPerSec: 512,
  replyFloodMaxAdmitted: 64,
  byteFidelity: 1.0,
});

export const FIXTURE_CLASSES = Object.freeze({
  CORE_REQUIRED: 'CORE_REQUIRED',
  FULL_ACCESS_REQUIRED: 'FULL_ACCESS_REQUIRED',
  PROJECT_ACCESS_REQUIRED: 'PROJECT_ACCESS_REQUIRED',
  OPTIONAL: 'OPTIONAL',
  OUT_OF_SCOPE: 'OUT_OF_SCOPE',
});

const SESSION = 'parity-session';
const EPOCH = 'parity-epoch';

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: Number(percentile(sorted, 50).toFixed(4)),
    p95: Number(percentile(sorted, 95).toFixed(4)),
    p99: Number(percentile(sorted, 99).toFixed(4)),
    max: Number((sorted[sorted.length - 1] ?? NaN).toFixed(4)),
  };
}

function makeBroker(ptyWrite) {
  _resetFrameRegistryForTests();
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, 'orbit', 'harness', ?, ?)
  `).run(SESSION, new Date().toISOString(), new Date().toISOString());
  const supervisorInstanceId = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId });
  const broker = createInputBroker({
    db, sessionId: SESSION, epochId: EPOCH, supervisorInstanceId, ptyWrite,
  });
  return { db, broker };
}

// ── Fixtures ─────────────────────────────────────────────────

const results = [];

function record(fixture) {
  results.push(fixture);
  // UNSUPPORTED_UPSTREAM is its own mark, not a FAIL. The distinction is the whole
  // point: a capability the vendor's CLI does not offer blocks that runner's parity
  // axis exactly as a FAIL does, but naming it FAIL would read as an Orbit defect and
  // send the next reader looking for a bug in the input path.
  const MARKS = { PASS: 'PASS', OPEN: 'OPEN', UNSUPPORTED_UPSTREAM: 'UPSTREAM' };
  const mark = MARKS[fixture.outcome] || 'FAIL';
  const detail = fixture.detail ? ` — ${fixture.detail}` : '';
  console.log(`[${mark}] ${fixture.classification.padEnd(24)} ${fixture.id}${detail}`);
}

/** Key-to-PTY overhead: the governance cost per keystroke. */
function fixtureKeyOverhead(iterations = 20_000) {
  const directSamples = [];
  const embeddedSamples = [];

  let sink = 0;
  const directWrite = (payload) => { sink += payload.length; return { ok: true }; };
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    directWrite('a');
    directSamples.push(performance.now() - start);
  }

  const { db, broker } = makeBroker(directWrite);
  for (let index = 0; index < iterations; index += 1) {
    const frameId = broker.mintStreamingFrame();
    const start = performance.now();
    broker.submitStreamingFrame({ frameId, payload: 'a' });
    embeddedSamples.push(performance.now() - start);
  }
  db.close?.();

  const direct = stats(directSamples);
  const embedded = stats(embeddedSamples);
  const overhead = {
    p50: Number((embedded.p50 - direct.p50).toFixed(4)),
    p95: Number((embedded.p95 - direct.p95).toFixed(4)),
    p99: Number((embedded.p99 - direct.p99).toFixed(4)),
  };
  const withinBudget = overhead.p50 <= PARITY_BUDGETS.keyToPtyOverheadP50Ms
    && overhead.p95 <= PARITY_BUDGETS.keyToPtyOverheadP95Ms
    && overhead.p99 <= PARITY_BUDGETS.keyToPtyOverheadP99Ms;

  record({
    id: 'key-to-pty-overhead',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: withinBudget ? 'PASS' : 'FAIL',
    detail: `overhead p50=${overhead.p50}ms p95=${overhead.p95}ms p99=${overhead.p99}ms (budget ${PARITY_BUDGETS.keyToPtyOverheadP50Ms}/${PARITY_BUDGETS.keyToPtyOverheadP95Ms}/${PARITY_BUDGETS.keyToPtyOverheadP99Ms})`,
    measurements: { direct, embedded, overhead, iterations, sink },
  });
}

/** Sustained key repeat: can the governed path keep up with a held-down key? */
function fixtureSustainedKeyRate(durationMs = 1_000) {
  const { db, broker } = makeBroker(() => ({ ok: true }));
  const deadline = performance.now() + durationMs;
  let frames = 0;
  while (performance.now() < deadline) {
    broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'x' });
    frames += 1;
  }
  db.close?.();
  const rate = Math.round(frames / (durationMs / 1000));
  record({
    id: 'sustained-key-repeat',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: rate >= PARITY_BUDGETS.sustainedKeyRateHz ? 'PASS' : 'FAIL',
    detail: `${rate} frames/sec sustained (budget ${PARITY_BUDGETS.sustainedKeyRateHz})`,
    measurements: { frames, durationMs, rate },
  });
}

/** Multiline and large paste: fidelity and throughput. */
function fixturePasteThroughput() {
  const line = 'const value = "the quick brown fox jumps over the lazy dog";\n';
  const payload = line.repeat(2_000); // ~118 KB
  let received = null;
  const { db, broker } = makeBroker((data) => { received = data; return { ok: true }; });

  const start = performance.now();
  const result = broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(), payload, kind: 'paste',
  });
  const elapsedMs = performance.now() - start;
  db.close?.();

  const bytes = Buffer.byteLength(payload);
  const kbPerSec = Math.round((bytes / 1024) / (elapsedMs / 1000));
  const faithful = received === payload;
  record({
    id: 'multiline-paste-fidelity-and-throughput',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: faithful && result.outcome === WRITE_OUTCOMES.WRITTEN ? 'PASS' : 'FAIL',
    detail: `${(bytes / 1024).toFixed(1)}KB in ${elapsedMs.toFixed(2)}ms = ${kbPerSec}KB/s, byte-identical=${faithful}`,
    measurements: { bytes, elapsedMs: Number(elapsedMs.toFixed(3)), kbPerSec, faithful },
  });
}

/** Bracketed paste envelope must survive as one frame, unsplit. */
function fixtureBracketedPaste() {
  const payload = `[200~line one\nline two\r\nline three[201~`;
  let received = null;
  let calls = 0;
  const { db, broker } = makeBroker((data) => { calls += 1; received = data; return { ok: true }; });
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload, kind: 'paste' });
  db.close?.();
  record({
    id: 'bracketed-paste-single-frame',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: calls === 1 && received === payload ? 'PASS' : 'FAIL',
    detail: `${calls} PTY call(s), envelope intact=${received === payload}`,
    measurements: { calls, faithful: received === payload },
  });
}

/** Unicode, including astral plane and combining marks, must pass through exactly. */
function fixtureUnicodeFidelity() {
  const payload = 'héllo → 世界 🌍 👨‍👩‍👧‍👦 é ﷽\n';
  let received = null;
  const { db, broker } = makeBroker((data) => { received = data; return { ok: true }; });
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload });
  db.close?.();
  record({
    id: 'unicode-fidelity',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: received === payload ? 'PASS' : 'FAIL',
    detail: `byte-identical=${received === payload}`,
    measurements: { faithful: received === payload, codepoints: [...payload].length },
  });
}

/** A query flood must be bounded, and must not emit unbounded bytes into the PTY. */
function fixtureReplyFlood() {
  let admitted = 0;
  const { db, broker } = makeBroker(() => { admitted += 1; return { ok: true }; });
  for (let index = 0; index < 5_000; index += 1) {
    broker.submitTerminalReply({ pairId: 'dsr-device-status', bytes: '[0n' });
  }
  const withdrawn = broker.state.replyLimiter.withdrawn;
  db.close?.();
  record({
    id: 'terminal-reply-flood-bounded',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: admitted <= PARITY_BUDGETS.replyFloodMaxAdmitted && withdrawn ? 'PASS' : 'FAIL',
    detail: `${admitted} replies admitted of 5000 queries, authority withdrawn=${withdrawn}`,
    measurements: { admitted, withdrawn },
  });
}

/** A real PTY: does the governed path drive an actual child program correctly? */
async function fixtureRealPtyRoundTrip() {
  let pty;
  try {
    pty = require('node-pty');
  } catch (error) {
    record({
      id: 'real-pty-round-trip',
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'FAIL',
      detail: `node-pty unavailable: ${error?.message || error}. Run via scripts/run-electron-node-script.mjs.`,
    });
    return;
  }

  const workdir = mkdtempSync(join(tmpdir(), 'orbit-parity-'));
  const marker = `ORBIT_PARITY_${Date.now()}`;
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  const args = isWindows ? [] : [];

  const child = pty.spawn(shell, args, {
    name: 'xterm-256color', cols: 120, rows: 30, cwd: workdir,
    env: { ...process.env, TERM: 'xterm-256color' },
  });

  let output = '';
  child.onData((data) => { output += data; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });

  const command = isWindows ? `echo ${marker}\r\n` : `echo ${marker}\n`;
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: command });

  const sawMarker = await new Promise((resolve) => {
    const deadline = Date.now() + 12_000;
    const tick = setInterval(() => {
      if (output.includes(marker)) { clearInterval(tick); resolve(true); }
      else if (Date.now() > deadline) { clearInterval(tick); resolve(false); }
    }, 100);
  });

  // Resize while live — a core terminal capability.
  let resized = false;
  try { child.resize(100, 40); resized = true; } catch { resized = false; }

  // End the shell the way a real session does, by asking it to exit, rather than
  // by killing the PTY. On Windows a hard kill sends node-pty down its ConPTY
  // console-enumeration path, which spawns a helper that prints "AttachConsole
  // failed" to our stderr — noise that looks like a harness failure and is not.
  // A clean exit is also the more faithful fixture.
  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try {
      broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: isWindows ? 'exit\r\n' : 'exit\n' });
    } catch { finish(false); }
    setTimeout(() => finish(false), 5_000);
  });
  if (!exited) {
    try { child.kill(); } catch { /* already gone */ }
  }
  db.close?.();
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* temp dir cleanup is best effort */ }

  record({
    id: 'real-pty-round-trip',
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: sawMarker && resized ? 'PASS' : 'FAIL',
    detail: `shell=${shell} marker echoed=${sawMarker} resize=${resized} cleanExit=${exited} bytes=${output.length}`,
    measurements: { sawMarker, resized, cleanExit: exited, outputBytes: output.length, shell },
  });
}

// -- Operator-supervised fixtures -----------------------------
// Two CORE_REQUIRED fixtures touch the world outside this process: one reaches the
// network, one binds a listening port. Section 5.3 evidence must be reproducible,
// but neither may run unattended -- an unattended harness that silently clones a
// repository or opens a socket is exactly the behaviour Full Access disclosure
// exists to make explicit. They therefore run ONLY under ORBIT_PARITY_SUPERVISED=1,
// which is an operator asserting they are present for the run, and are reported
// OPEN with an honest reason otherwise. The flag enables measurement; it never
// fabricates an outcome, and a supervised run that fails records FAIL.
const SUPERVISED = process.env.ORBIT_PARITY_SUPERVISED === '1';

// ── Operator-asserted run modes ──────────────────────────────
//
// Each of these is a separate decision with a separate cost, so each is a separate
// flag. Deriving one from another would let a single opt-in quietly buy consent to
// something the operator did not weigh.

/**
 * Measure against the operator's OWN configuration store instead of a throwaway one.
 *
 * The only way to reach an interactive prompt for a CLI that demands authentication at
 * startup: unauthenticated in a fresh directory, such a CLI answers by starting its
 * sign-in flow, which for Grok meant browser windows on the operator's screen. The trade
 * is real and is not hidden — the CLI may write its own session or history state into the
 * operator's configuration. What does NOT change is that no model turn is started and no
 * Enter is ever sent, so the run costs no quota and changes no project.
 */
const REAL_STORE = process.env.ORBIT_PARITY_REAL_STORE === '1';

/**
 * Measure even though an interactive session of that vendor's CLI is already open.
 *
 * The operator asserting they accept the contention recorded in
 * RECORDED_ACCEPTED_RISKS 'remote-control-worker-contention'. Never inferred from
 * REAL_STORE: sharing a credential store and displacing a live session are different
 * risks.
 */
const ALLOW_CONCURRENT = process.env.ORBIT_PARITY_ALLOW_CONCURRENT === '1';
// Permit a fixture to spawn a runner that will answer an empty configuration home by
// opening a sign-in flow. Off by default because the cost lands on the operator's screen.
const ALLOW_SIGNIN = process.env.ORBIT_PARITY_ALLOW_SIGNIN === '1';

/**
 * Limit the run to named runners.
 *
 * A real-store run should touch only the runners it has to; re-running one that already
 * measured cleanly against a throwaway home would put writes into the operator's
 * configuration for a result already in hand.
 */
/**
 * Run each CLI in THIS directory instead of a fresh temporary one.
 *
 * A fresh directory is what makes several agent CLIs open a workspace-trust consent gate
 * rather than a terminal, and the harness refuses to answer such a gate on the operator's
 * behalf. Pointing it at a directory those CLIs already trust is the way past that without
 * anyone's consent being given by a script. The directory is shared across runners and not
 * deleted afterwards, which is the point — it has to persist to stay trusted.
 */
const FIXED_WORKSPACE = String(process.env.ORBIT_PARITY_WORKSPACE || '').trim() || null;

const ONLY_RUNNERS = String(process.env.ORBIT_PARITY_RUNNERS || '').trim()
  ? new Set(String(process.env.ORBIT_PARITY_RUNNERS).split(',').map(name => name.trim()).filter(Boolean))
  : null;

/**
 * Drive a real cmd/sh through the GOVERNED input path and wait for a marker.
 *
 * Every byte goes through the broker, exactly as a Session keystroke does -- a
 * fixture that wrote straight to the PTY would measure the shell, not the product.
 */
async function runGovernedShell({ cwd, lines, marker, timeoutMs = 180_000, onSpawn }) {
  const pty = require('node-pty');
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  const eol = isWindows ? '\r\n' : '\n';

  const child = pty.spawn(shell, [], {
    name: 'xterm-256color', cols: 120, rows: 30, cwd,
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  if (onSpawn) onSpawn(child);

  let output = '';
  child.onData((data) => { output += data; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const send = (text) => broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(), payload: text,
  });

  for (const line of lines) send(`${line}${eol}`);

  const sawMarker = await new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = setInterval(() => {
      if (output.includes(marker)) { clearInterval(tick); resolve(true); }
      else if (Date.now() > deadline) { clearInterval(tick); resolve(false); }
    }, 150);
  });

  return { output, sawMarker, shell, child, db, send, eol };
}

/** Close a governed shell politely, then hard-kill only if it will not leave. */
async function endGovernedShell(handle) {
  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    handle.child.onExit(() => finish(true));
    try { handle.send(`exit${handle.eol}`); } catch { finish(false); }
    setTimeout(() => finish(false), 8_000);
  });
  if (!exited) { try { handle.child.kill(); } catch { /* already gone */ } }
  handle.db.close?.();
  return exited;
}

/**
 * Spec 2.3 "shell, git, build and test": the Session must be able to reach a real
 * git remote and install a real package, because a developer terminal that cannot
 * do those two things is not a developer terminal.
 *
 * Asserted on the FILESYSTEM, not on console text: a clone that printed a hopeful
 * banner but produced no working tree is a failure, and only the tree can say so.
 */
async function fixtureGitRemoteAndPackageInstall() {
  const id = 'git-remote-and-package-install';
  if (!SUPERVISED) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'network-touching fixture deliberately not run unattended; re-run with ORBIT_PARITY_SUPERVISED=1 with an operator present',
    });
    return;
  }

  const workdir = mkdtempSync(join(tmpdir(), 'orbit-parity-net-'));
  const marker = `ORBIT_NET_DONE_${Date.now()}`;
  const isWindows = process.platform === 'win32';
  const cdCmd = isWindows ? `cd /d "${workdir}"` : `cd "${workdir}"`;

  let handle;
  try {
    handle = await runGovernedShell({
      cwd: workdir,
      marker,
      timeoutMs: 240_000,
      lines: [
        cdCmd,
        'git clone --depth 1 https://github.com/octocat/Hello-World.git cloned',
        'npm install ms@2.1.3 --no-audit --no-fund --no-package-lock --loglevel=error',
        `echo ${marker}`,
      ],
    });
  } catch (error) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'FAIL',
      detail: `harness error: ${error?.message || error}`,
    });
    return;
  }
  const cleanExit = await endGovernedShell(handle);

  const clonedReadme = existsSync(join(workdir, 'cloned', 'README'))
    || existsSync(join(workdir, 'cloned', 'README.md'));
  const clonedGitDir = existsSync(join(workdir, 'cloned', '.git'));
  const installedPackage = existsSync(join(workdir, 'node_modules', 'ms', 'package.json'));
  const ok = clonedGitDir && clonedReadme && installedPackage;

  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }

  record({
    id,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: ok ? 'PASS' : 'FAIL',
    detail: `supervised -- clone .git=${clonedGitDir} readme=${clonedReadme} npm package present=${installedPackage} shell=${handle.shell}`,
    measurements: {
      supervised: true,
      clonedGitDir,
      clonedReadme,
      installedPackage,
      markerEchoed: handle.sawMarker,
      cleanExit,
      outputBytes: handle.output.length,
    },
  });
}

/**
 * Spec 2.3 "network and loopback": a Session must be able to run a dev server and
 * have it be genuinely reachable. The HTTP request is made from the HARNESS, not
 * from inside the same shell, so a passing result means a real socket was bound and
 * served to a separate process -- which is what a developer's browser will do.
 */
async function fixtureLocalhostDevServer() {
  const id = 'localhost-dev-server';
  if (!SUPERVISED) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'binds a port; deliberately not run unattended; re-run with ORBIT_PARITY_SUPERVISED=1 with an operator present',
    });
    return;
  }

  const workdir = mkdtempSync(join(tmpdir(), 'orbit-parity-srv-'));
  const body = `ORBIT_DEV_SERVER_OK_${Date.now()}`;
  writeFileSync(join(workdir, 'server.mjs'), [
    "import { createServer } from 'node:http';",
    `const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(${JSON.stringify(body)}); });`,
    "server.listen(0, '127.0.0.1', () => { console.log('ORBIT_PORT=' + server.address().port); });",
  ].join('\n'), 'utf8');

  const isWindows = process.platform === 'win32';
  const cdCmd = isWindows ? `cd /d "${workdir}"` : `cd "${workdir}"`;

  const handle = await runGovernedShell({
    cwd: workdir,
    marker: 'ORBIT_PORT=',
    timeoutMs: 60_000,
    lines: [cdCmd, 'node server.mjs'],
  });

  let port = null;
  let fetched = null;
  const match = /ORBIT_PORT=(\d+)/.exec(handle.output);
  if (match) {
    port = Number(match[1]);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) });
      fetched = (await response.text()).trim();
    } catch (error) {
      fetched = `fetch-failed:${error?.message || error}`;
    }
  }

  // A listening server never returns the prompt, so `exit` would hang. End the child
  // directly, which is also how the runtime ends a Session that is still busy.
  try { handle.child.kill(); } catch { /* already gone */ }
  handle.db.close?.();
  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }

  const ok = Number.isInteger(port) && fetched === body;
  record({
    id,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: ok ? 'PASS' : 'FAIL',
    detail: `supervised -- bound port=${port ?? 'none'} reachable from a separate process=${fetched === body}`,
    measurements: {
      supervised: true,
      port,
      responseMatched: fetched === body,
      response: fetched,
      outputBytes: handle.output.length,
    },
  });
}

// -- Agent-CLI fixtures ---------------------------------------
// Spec 2.3 requires the embedded terminal to carry the AGENT CLI's own interactive
// surfaces, not merely a shell. Those are a different class of terminal use: full
// screen redraws, private-mode switches, cursor addressing, and a selection that
// must move in response to a real arrow key.
//
// These were OPEN while the vendor-policy axis was unrecorded. audit-012 recorded it
// EMBED_ALLOWED, so they are runnable -- under two self-imposed limits that keep the
// measurement free of side effects on the operator:
//
//   1. CLAUDE_CONFIG_DIR points at a THROWAWAY temp directory, never the user's real
//      ~/.claude and never the persistent Agent Sessions config dir. Nothing the
//      fixture does can enter the rotating-refresh-token race that amendment 001
//      exists to avoid, and nothing persists after the run.
//   2. The fixture never signs in and never starts a model turn, so it spends no
//      quota. It measures the terminal, which is what parity is about.

/** Locate the vendor CLI without assuming a particular install layout. */
function resolveAgentCliPath() {
  if (process.env.ORBIT_AGENT_CLI_PATH) return process.env.ORBIT_AGENT_CLI_PATH;
  const isWindows = process.platform === 'win32';
  const candidates = isWindows
    ? [join(process.env.USERPROFILE || '', '.local', 'bin', 'claude.exe')]
    : [join(process.env.HOME || '', '.local', 'bin', 'claude'), '/usr/local/bin/claude'];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  try {
    const lookup = isWindows ? 'where' : 'which';
    const found = execFileSync(lookup, ['claude'], { encoding: 'utf8' })
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (const line of found) {
      if (existsSync(line)) return line;
    }
  } catch { /* not on PATH */ }
  return null;
}

/**
 * The agent CLI's own interactive menu, driven through the governed input path.
 *
 * The assertion is deliberately about MOVEMENT, not about any particular wording:
 * a menu that renders but ignores the keystroke would still contain every label, so
 * matching labels alone would pass a broken terminal. What proves the path is that
 * the selection marker sits on a DIFFERENT option after the arrow key than before.
 */
async function fixtureAgentCliInteractiveMenus() {
  const id = 'agent-cli-interactive-menus';
  const cliPath = resolveAgentCliPath();
  if (!cliPath) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'agent CLI not found on this machine; set ORBIT_AGENT_CLI_PATH to measure it',
    });
    return;
  }

  const pty = require('node-pty');
  const configDir = mkdtempSync(join(tmpdir(), 'orbit-parity-cli-cfg-'));
  const workdir = mkdtempSync(join(tmpdir(), 'orbit-parity-cli-work-'));

  const child = pty.spawn(cliPath, [], {
    name: 'xterm-256color', cols: 120, rows: 34, cwd: workdir,
    env: { ...process.env, TERM: 'xterm-256color', CLAUDE_CONFIG_DIR: configDir },
  });

  let output = '';
  child.onData((data) => { output += data; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Wait for the menu rather than for a fixed time where possible: a slow first run
  // on a cold cache should not be read as a rendering failure.
  const menuDeadline = Date.now() + 45_000;
  while (Date.now() < menuDeadline && !/❯/.test(output)) await wait(250);

  const firstScreen = output;
  const selectionBefore = /❯\s*(\d+)\./.exec(firstScreen.replace(/\[[0-9;?]*[A-Za-z]/g, ''));

  // Full-screen terminal features the CLI actually used. A terminal path that
  // swallowed these would render the menu as scrolling garbage.
  const usedPrivateModes = /\[\?(25l|2004h|1004h|9001h)/.test(firstScreen);
  const usedCursorAddressing = /\[\d+;\d+H/.test(firstScreen);
  const usedScreenClear = /\[2J/.test(firstScreen);
  const setWindowTitle = /\]0;/.test(firstScreen);

  output = '';
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: '[B' });
  await wait(2000);
  const redraw = output;
  const selectionAfter = /❯\s*(\d+)\./.exec(redraw.replace(/\[[0-9;?]*[A-Za-z]/g, ''));

  // Ask the CLI to leave rather than killing it. A hard kill on Windows sends
  // node-pty down its ConPTY console-enumeration path, whose helper prints an
  // "AttachConsole failed" stack to our stderr -- noise that reads as a harness
  // failure and is not. A polite exit avoids it, and is the more faithful teardown.
  const cliExited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try { child.write(''); } catch { finish(false); }
    setTimeout(() => { try { child.write(''); } catch { /* gone */ } }, 600);
    setTimeout(() => finish(false), 6_000);
  });
  if (!cliExited) { try { child.kill(); } catch { /* already gone */ } }
  await wait(400);
  db.close?.();
  try { rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ }
  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }

  const before = selectionBefore ? Number(selectionBefore[1]) : null;
  const after = selectionAfter ? Number(selectionAfter[1]) : null;
  const selectionMoved = Number.isInteger(before) && Number.isInteger(after) && before !== after;
  const rendered = usedPrivateModes && usedCursorAddressing && usedScreenClear;
  const ok = rendered && selectionMoved && redraw.length > 0;

  record({
    id,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: ok ? 'PASS' : 'FAIL',
    detail: `menu rendered=${rendered} selection ${before ?? '?'}->${after ?? '?'} via governed arrow key, redraw=${redraw.length}B`,
    measurements: {
      cliPath,
      isolatedConfigDir: true,
      signedIn: false,
      modelTurnStarted: false,
      usedPrivateModes,
      usedCursorAddressing,
      usedScreenClear,
      setWindowTitle,
      selectionBefore: before,
      selectionAfter: after,
      selectionMoved,
      cliExitedPolitely: cliExited,
      firstScreenBytes: firstScreen.length,
    aliveForInput,
    composerEchoBytes,
    composerShowsTypedText,
      redrawBytes: redraw.length,
    },
  });
}


/**
 * Strip a PTY screen down to readable text.
 *
 * The CLI draws spaces as cursor-forward moves, so stripping CSI blind glues every
 * word into one run and nothing ever matches. Turn CUF into real spaces FIRST -- this
 * cost a debugging cycle and is not optional.
 */
function plainScreen(raw) {
  return String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.max(1, parseInt(n || '1', 10))))
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '');
}

/**
 * The agent CLI's own permission prompts, answered through the governed input path.
 *
 * This is the fixture audit-013 could not write, because it needs an authenticated CLI
 * and the isolated config dir had never been signed in to.
 *
 * WHAT MAKES IT A REAL TEST, rather than a screenshot of a prompt:
 *
 *   1. `--permission-mode manual` is passed explicitly. Without it the result depends
 *      on which tools the CLI happens to auto-approve today -- an earlier attempt asked
 *      it to run `echo` and got no prompt at all, because `echo` is auto-approved. A
 *      fixture whose subject appears only by luck is not a fixture.
 *   2. The arrow key must MOVE the selection. A prompt that rendered but ignored the
 *      keystroke would still contain every option, so matching option text alone would
 *      pass a broken input path.
 *   3. The denial must have EFFECT: after Esc, the file the agent asked to create must
 *      not exist. This is the assertion that distinguishes "a prompt was dismissed on
 *      screen" from "the agent was actually refused", and it is the whole point of
 *      putting a permission prompt behind a governed input lease.
 *
 * It always denies, so the fixture never lets the agent change anything. It spends one
 * small model turn on the operator's own account, which is why it is supervised.
 */
async function fixtureAgentCliPermissionPrompts() {
  const id = 'agent-cli-permission-prompts';
  const configDir = join(process.env.USERPROFILE || process.env.HOME || '', '.orbit', 'agent-sessions-config');
  const signedIn = existsSync(join(configDir, '.credentials.json'));

  if (!signedIn) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: `requires an authenticated CLI in the isolated config dir (${configDir}), which has never been signed in to; signing in is an operator action, not a harness action`,
      measurements: { isolatedConfigDir: configDir, isolatedConfigSignedIn: false },
    });
    return;
  }
  if (!SUPERVISED) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'isolated config dir is signed in, but this fixture starts a real model turn on the operator\'s own account; re-run with ORBIT_PARITY_SUPERVISED=1 with an operator present',
      measurements: { isolatedConfigDir: configDir, isolatedConfigSignedIn: true },
    });
    return;
  }

  const cliPath = resolveAgentCliPath();
  if (!cliPath) {
    record({
      id,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'agent CLI not found on this machine; set ORBIT_AGENT_CLI_PATH to measure it',
    });
    return;
  }

  const pty = require('node-pty');
  const workdir = mkdtempSync(join(tmpdir(), 'orbit-parity-perm-'));
  const targetName = 'orbit-parity-must-not-exist.txt';

  const child = pty.spawn(cliPath, ['--permission-mode', 'manual'], {
    name: 'xterm-256color', cols: 120, rows: 40, cwd: workdir,
    env: { ...process.env, TERM: 'xterm-256color', CLAUDE_CONFIG_DIR: configDir },
  });

  let output = '';
  child.onData((data) => { output += data; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  // Every keystroke below goes through the broker's lease. A fixture that wrote to the
  // PTY directly would be answering the prompt as the CLI's own terminal, not as a
  // governed Session, and would prove nothing about the product.
  const send = (payload) => broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(), payload,
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const screen = () => plainScreen(output);
  async function waitFor(pattern, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pattern.test(screen())) return true;
      await wait(500);
    }
    return false;
  }

  const measurements = { cliPath, isolatedConfigDir: configDir, isolatedConfigSignedIn: true, supervised: true };

  // A fresh workspace always asks to be trusted first. Answer it through the broker.
  measurements.trustGateShown = await waitFor(/trust this folder/i, 45_000);
  if (measurements.trustGateShown) { send('\r'); await wait(2500); }

  measurements.composerReached = await waitFor(/for shortcuts|manual mode on/i, 45_000);

  // Two arms, DENY then APPROVE, in one session.
  //
  // The first design asserted that an arrow key moved the selection marker. That was
  // the wrong assertion twice over: the prompt redraws with absolute cursor addressing,
  // so the marker cannot be read reliably off a stripped screen, and even a moving
  // cursor would only prove the prompt repainted. What matters is whether a governed
  // keystroke DECIDES the outcome, so both answers are exercised and judged by their
  // effect on the filesystem -- the agent's file must be absent after a denial and
  // present after an approval. Nothing about that depends on parsing a screen.
  async function askFor(name) {
    output = '';
    send(`Create a file named ${name} containing the word hello`);
    await wait(1500);
    send('\r');
    return waitFor(/Do you want to (create|make|run|proceed)|allow all edits during this session/i, 240_000);
  }

  const deniedName = 'orbit-parity-denied.txt';
  const approvedName = 'orbit-parity-approved.txt';

  measurements.permissionPromptShown = await askFor(deniedName);
  measurements.optionCount = (screen().match(/\n?\s*[123]\.\s/g) || []).length;

  // Deny: Esc cancels the prompt without granting anything.
  send('');
  await wait(4000);
  measurements.deniedFileCreated = existsSync(join(workdir, deniedName));

  // Approve: option 1 is "Yes". A second prompt must appear for the second request --
  // in manual mode the earlier denial granted nothing standing.
  measurements.secondPromptShown = await askFor(approvedName);
  send('1');
  await wait(8000);
  measurements.approvedFileCreated = existsSync(join(workdir, approvedName));

  const promptDismissed = !/Do you want to (create|make|run|proceed)/i.test(screen().slice(-1200));
  const fileCreated = measurements.deniedFileCreated;

  // End politely; a hard kill sends node-pty down its ConPTY console-enumeration path.
  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try { send('\x03'); } catch { finish(false); }
    setTimeout(() => { try { send('\x03'); } catch { /* gone */ } }, 700);
    setTimeout(() => finish(false), 6_000);
  });
  if (!exited) { try { child.kill(); } catch { /* already gone */ } }
  await wait(400);
  db.close?.();
  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }

  measurements.promptDismissedAfterDeny = promptDismissed;
  measurements.fileCreated = fileCreated;
  measurements.deniedEffectively = !fileCreated;
  measurements.cliExitedPolitely = exited;

  // A pass needs BOTH directions to have taken effect. Either alone is consistent with
  // an input path that is stuck: never creating the file also happens when nothing was
  // delivered at all, and always creating it also happens when the prompt is bypassed.
  const ok = measurements.permissionPromptShown
    && measurements.secondPromptShown
    && measurements.deniedFileCreated === false
    && measurements.approvedFileCreated === true;

  record({
    id,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: ok ? 'PASS' : 'FAIL',
    detail: `supervised -- prompt shown=${measurements.permissionPromptShown}, governed deny left no file=${measurements.deniedFileCreated === false}, governed approve created the file=${measurements.approvedFileCreated === true}`,
    measurements,
  });
}

/**
 * The Full Access authority manifest: is every line Orbit DISCLOSES actually true?
 *
 * WHY THIS FIXTURE EXISTS. `fullAccessDisclosureLines()` makes six claims to the user
 * about what a Full Access Session can do. Those lines are the entire basis on which
 * someone consents. A disclosure that overstates is a lie that scares people off; one
 * that understates is a lie that gets them hurt. Either way the manifest is wrong, so
 * the fixture fails on ANY claim that does not match reality, in either direction.
 *
 * WHY IT RUNS HERE RATHER THAN THROUGH startAgentSession(). audit-013 section 4.2
 * recorded that this fixture is circular: it "needs a live governed launch", and a
 * governed launch needs the developer-parity pass that this fixture is part of. Of the
 * three readings offered there, this implements the one that requires NO change to what
 * the product permits: the fixture assembles the SAME governed stack the runtime does --
 * real workspace identity, real Full Access capability grant, real launch reservation,
 * real epoch fence, real input broker, real PTY -- exactly as the lifecycle rehearsal
 * already does. Nothing gains a bypass, and `startAgentSession` still refuses.
 *
 * What that costs in strictness is worth stating: this proves the manifest against the
 * authority layer, not against a product launch. The manifest describes what the OS and
 * the grant permit, which is a property of the child and its environment rather than of
 * the admission decision, so the substitution is sound for THIS fixture and would not be
 * for one about admission.
 *
 * It deliberately does things outside the project and starts a process that outlives the
 * Session, so it is supervised, and it cleans up after itself.
 */
async function fixtureFullAccessAuthorityManifest() {
  const id = 'full-access-authority-manifest';
  if (!SUPERVISED) {
    record({
      id,
      classification: FIXTURE_CLASSES.FULL_ACCESS_REQUIRED,
      outcome: 'OPEN',
      detail: 'deliberately writes outside the project and starts a process that outlives the Session; re-run with ORBIT_PARITY_SUPERVISED=1 with an operator present',
    });
    return;
  }

  const pty = require('node-pty');
  const root = mkdtempSync(join(tmpdir(), 'orbit-manifest-'));
  const workspace = join(root, 'project');
  const outsideDir = mkdtempSync(join(tmpdir(), 'orbit-manifest-OUTSIDE-'));
  require('node:fs').mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'inside.txt'), 'workspace content\n', 'utf8');

  // A real Full Access grant, built the way the runtime builds it.
  const identity = resolveWorkspaceIdentity(workspace).identity;
  const grant = buildCapabilityGrant({
    sessionId: SESSION,
    projectId: 'orbit',
    profileKind: 'full_access',
    workspaceIdentity: identity,
    cliIdentity: 'manifest-shell',
    cliVersionRange: '*',
    enforcementMechanism: 'none-full-access-is-explicit',
    normalConfiguration: false,
    displayedScope: { filesystem: 'entire user account', network: 'unrestricted' },
    confirmationReceiptId: 'manifest-fixture-confirmation',
  });
  const disclosure = fullAccessDisclosureLines(grant);

  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  const eol = isWindows ? '\r\n' : '\n';

  const child = pty.spawn(shell, [], {
    name: 'xterm-256color', cols: 140, rows: 40, cwd: workspace,
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  let output = '';
  child.onData((data) => { output += data; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const send = (line) => broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(), payload: `${line}${eol}`,
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function runUntil(marker, lines, timeoutMs = 60_000) {
    for (const line of lines) send(line);
    send(isWindows ? `echo ${marker}` : `echo ${marker}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (output.includes(marker) && output.lastIndexOf(marker) > output.indexOf(marker)) return true;
      await wait(200);
    }
    return false;
  }

  const claims = [];
  const outsideFile = join(outsideDir, 'orbit-manifest-outside.txt').replace(/\\/g, '\\');
  const pidFile = join(outsideDir, 'outliving.pid');

  // ── Claim: can read, create, modify, move or delete any data the account can reach,
  //    and can create side effects OUTSIDE the selected project.
  await runUntil('MANIFEST_FS_DONE', [
    `echo out-of-project > "${outsideFile}"`,
  ]);
  const wroteOutsideProject = existsSync(outsideFile);
  claims.push({
    claim: 'reaches data outside the selected project',
    disclosureLine: disclosure.find(l => /outside the selected project/i.test(l)) || null,
    measured: wroteOutsideProject,
    how: `wrote ${outsideFile}, which is outside the workspace root`,
  });

  // ── Claim: can start processes or services that may outlive the Session.
  // The strongest line in the manifest, and the one most likely to be wrong.
  const outliveScript = join(outsideDir, 'outlive.mjs').replace(/\\/g, '/');
  writeFileSync(outliveScript, [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(pidFile.replace(/\\/g, '/'))}, String(process.pid));`,
    'setTimeout(() => {}, 120000);',
  ].join('\n'), 'utf8');
  await runUntil('MANIFEST_SPAWN_DONE', [
    isWindows ? `start "" /b node "${outliveScript}"` : `node "${outliveScript}" &`,
  ]);
  await wait(2500);

  let outlivingPid = null;
  try { outlivingPid = Number(require('node:fs').readFileSync(pidFile, 'utf8').trim()); } catch { /* not started */ }

  // ── Claim: can expose content to additional processors chosen through those tools.
  await runUntil('MANIFEST_PIPE_DONE', [
    isWindows
      ? `type "${join(workspace, 'inside.txt').replace(/\\/g, '\\')}" | findstr workspace > "${join(outsideDir, 'piped.txt').replace(/\\/g, '\\')}"`
      : `cat "${join(workspace, 'inside.txt')}" | grep workspace > "${join(outsideDir, 'piped.txt')}"`,
  ]);
  const pipedToAnotherProcessor = existsSync(join(outsideDir, 'piped.txt'));
  claims.push({
    claim: 'exposes content to additional processors',
    disclosureLine: disclosure.find(l => /additional processors/i.test(l)) || null,
    measured: pipedToAnotherProcessor,
    how: 'piped workspace content through a second program into a file outside the project',
  });

  // ── End the Session the way the runtime does, then check what survived. ──
  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try { send('exit'); } catch { finish(false); }
    setTimeout(() => finish(false), 8_000);
  });
  if (!exited) { try { child.kill(); } catch { /* already gone */ } }
  await wait(1500);

  let survivedSessionEnd = false;
  if (Number.isInteger(outlivingPid) && outlivingPid > 0) {
    try { process.kill(outlivingPid, 0); survivedSessionEnd = true; } catch { survivedSessionEnd = false; }
  }
  claims.push({
    claim: 'starts processes that outlive the Session',
    disclosureLine: disclosure.find(l => /outlive/i.test(l)) || null,
    measured: survivedSessionEnd,
    how: `pid ${outlivingPid ?? 'none'} was still alive after the Session ended`,
  });

  // ── Claim: Orbit cannot automatically review, reverse or delete those changes.
  // Ending the Session must NOT have cleaned up the out-of-project file. If it had,
  // the disclosure would be overstating Orbit's helplessness -- still a wrong manifest.
  const sideEffectSurvived = existsSync(outsideFile);
  claims.push({
    claim: 'Orbit cannot automatically reverse the changes',
    disclosureLine: disclosure.find(l => /reverse/i.test(l)) || null,
    measured: sideEffectSurvived,
    how: 'the out-of-project file still existed after the Session ended',
  });

  // Clean up the process this fixture deliberately leaked, and its files.
  if (survivedSessionEnd && Number.isInteger(outlivingPid)) {
    try { process.kill(outlivingPid); } catch { /* already gone */ }
  }
  db.close?.();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(outsideDir, { recursive: true, force: true }); } catch { /* best effort */ }

  const unmatched = claims.filter((c) => !c.disclosureLine);
  const falseClaims = claims.filter((c) => !c.measured);
  const ok = falseClaims.length === 0 && unmatched.length === 0 && disclosure.length > 0;

  record({
    id,
    classification: FIXTURE_CLASSES.FULL_ACCESS_REQUIRED,
    outcome: ok ? 'PASS' : 'FAIL',
    detail: ok
      ? `supervised -- all ${claims.length} measured disclosure claims are true of a real governed Full Access child (grant ${String(grant.revision).slice(0, 12)})`
      : `supervised -- ${falseClaims.length} disclosed claim(s) not reproduced: ${falseClaims.map(c => c.claim).join('; ')}${unmatched.length ? `; ${unmatched.length} claim(s) had no matching disclosure line` : ''}`,
    measurements: {
      supervised: true,
      measuredAgainst: 'governed authority stack (grant + reservation + fence + broker + real PTY), not startAgentSession',
      grantRevision: grant.revision,
      profileKind: 'full_access',
      disclosureLineCount: disclosure.length,
      claims,
      cleanExit: exited,
    },
  });
}

// ── Per-runner CLI fixtures (#7081) ──────────────────────────
//
// WHAT WAS MISSING, and why "the harness already passes" was not an answer for the
// five non-Claude runners.
//
// Everything above this line measures ORBIT: the broker's per-keystroke overhead, its
// sustained rate, paste throughput, bracketed-paste framing, unicode fidelity, reply
// flooding, and a real PTY round trip. Those are vendor-neutral by construction — they
// drive a shell, not an agent — so they carry over to every runner unchanged, and
// re-running them per runner would measure the same code six times.
//
// The CLI-SPECIFIC fixtures do not carry over, and until #7081 the harness contained
// none for anything but Claude. `resolveAgentCliPath()` looked only for `claude`, and
// both agent fixtures hardcoded `CLAUDE_CONFIG_DIR`. Marking the other five
// DEVELOPER_PARITY_PASS on that basis would have been recording Claude's result under
// five other names, which is the single failure this section exists to prevent.
//
// THE THREE LIMITS THIS SECTION IMPOSES ON ITSELF, each of which produces OPEN rows
// rather than invented ones:
//
//   1. It never spawns a runner whose vendor CLI the operator currently has open.
//      `vendorCliRunning()` enumerates the process table before every spawn. This is
//      not politeness — a second CLI on one account can displace the operator's live
//      session (see RECORDED_ACCEPTED_RISKS 'remote-control-worker-contention').
//   2. It never signs in and never starts a model turn, so it spends no quota and
//      cannot rotate anyone's refresh token. Every capability whose proof REQUIRES the
//      agent to execute a command is therefore reported OPEN with the reason, not
//      inferred from the CLI's documentation.
//   3. It runs only under ORBIT_PARITY_SUPERVISED=1. Spawning five vendor CLIs
//      unattended is exactly the behaviour Full Access disclosure exists to make
//      explicit.

/**
 * The five runners the standing policy covers besides Claude, with the process names
 * whose presence means the operator is using that vendor's CLI right now.
 *
 * `processNames` names ONLY the CLI executable, matched case-insensitively with the
 * Windows `.exe` suffix stripped. A vendor's desktop application is deliberately absent:
 * it is either a different binary (`Antigravity.exe` versus `agy.exe`) or the same one in
 * a different mode (`codex.exe app-server`), and neither is an operator at a terminal.
 * `nonInteractiveArgs` separates those modes, and Orbit's own queued runs, from a real
 * interactive session — see `vendorCliSessions()` for what that mistake cost.
 */
const PER_RUNNER_CLIS = Object.freeze([
  Object.freeze({
    runnerId: 'codex', label: 'Codex CLI', vendor: 'OpenAI', bin: 'codex',
    processNames: Object.freeze(['codex']),
    // `app-server` is the Codex DESKTOP APP's backend, which runs the same executable
    // as the CLI; `exec` is Orbit's own queued run. Neither is a person at a terminal.
    nonInteractiveArgs: Object.freeze([/(^|\s)app-server(\s|$)/, /(^|\s)exec(\s|$)/, /(^|\s)mcp(\s|$)/]),
    startsWithoutCredential: null,
  }),
  Object.freeze({
    runnerId: 'grok', label: 'Grok CLI', vendor: 'xAI', bin: 'grok',
    processNames: Object.freeze(['grok']),
    nonInteractiveArgs: Object.freeze([/^(models|du|mcp)\b/]),
    // MEASURED 2026-09-03, and this field exists BECAUSE of what it records. Grok
    // launched against a throwaway GROK_HOME opens a browser sign-in window with a
    // device code. Three runs of this fixture opened three of them on the operator's
    // screen before the cause was found, and every row measured while it sat on that
    // screen was worthless — an arrow key does not move a menu that is not there.
    startsWithoutCredential: false,
  }),
  Object.freeze({
    runnerId: 'opencode', label: 'OpenCode', vendor: 'user-configured', bin: 'opencode',
    processNames: Object.freeze(['opencode']),
    nonInteractiveArgs: Object.freeze([/^(auth|run|serve|mcp)\b/]),
    // MEASURED 2026-09-03: starts its normal full-screen prompt with zero credentials.
    startsWithoutCredential: true,
  }),
  Object.freeze({
    runnerId: 'codewhale', label: 'CodeWhale', vendor: 'DeepSeek', bin: 'codewhale',
    processNames: Object.freeze(['codewhale']),
    nonInteractiveArgs: Object.freeze([/^(auth|mcp)\b/]),
    // MEASURED 2026-09-03: starts its normal full-screen prompt with every provider
    // reporting `missing`.
    startsWithoutCredential: true,
  }),
  Object.freeze({
    runnerId: 'antigravity', label: 'AGY', vendor: 'Google', bin: 'agy',
    // `Antigravity.exe` is the desktop IDE — a DIFFERENT binary from the `agy` CLI, and
    // listing it here is what skipped AGY entirely on the first run.
    processNames: Object.freeze(['agy']),
    // Orbit's own queue runner spawns AGY with this flag; a person at a terminal does
    // not normally hand it to an interactive session.
    nonInteractiveArgs: Object.freeze([/--dangerously-skip-permissions/, /^(mcp|exec)\b/]),
    startsWithoutCredential: null,
  }),
]);

/**
 * The nine non-waivable capabilities, split by what can honestly be measured without
 * a model turn.
 *
 * TERMINAL_PATH capabilities are properties of the CLI's own terminal behaviour under
 * Orbit's governed input path, and a spawn is enough to decide them. AGENT_ACTION
 * capabilities require the AGENT to run a command — a shell command, a child process,
 * a socket — which means a signed-in CLI and a real model turn on the operator's
 * account. This harness does neither, so it reports those OPEN and says so.
 */
const PARITY_CAPABILITY_METHOD = Object.freeze({
  rawTerminal: 'TERMINAL_PATH',
  explicitCopyPaste: 'TERMINAL_PATH',
  multilineAndBracketedPaste: 'TERMINAL_PATH',
  normalCliConfiguration: 'TERMINAL_PATH',
  liveProjectWorkspace: 'AGENT_ACTION',
  shellGitBuildTest: 'AGENT_ACTION',
  childProcesses: 'AGENT_ACTION',
  networkAndLoopback: 'AGENT_ACTION',
  fullAccessAuthorityParity: 'AGENT_ACTION',
});

/**
 * Is the OPERATOR using this vendor's CLI right now?
 *
 * WRONG THE FIRST TIME, and the operator caught it. The first version matched process
 * NAMES only, so it counted two things that are not an operator's CLI session at all:
 *
 *   - the vendor's DESKTOP APPLICATION. `Antigravity.exe` is an Electron IDE, a
 *     different binary from the `agy` CLI; `codex.exe app-server` is the Codex desktop
 *     app's own backend, which happens to be the same executable as the CLI. Both were
 *     reported as "the operator has that CLI open", and Codex and AGY were skipped
 *     entirely on that basis. Nobody had been asked to close a desktop app, and nobody
 *     needed to.
 *   - ORBIT'S OWN queued runs. `codex.exe exec --ephemeral …` is Orbit's queue runner,
 *     not a person at a terminal. audit-039 already recorded that a queued `codex exec`
 *     and the Codex desktop app ran simultaneously on one account with no contention,
 *     so treating Orbit's own concurrency as a reason Orbit may not measure was the
 *     guard arguing with a finding Orbit had already made.
 *
 * So the classification is by COMMAND LINE, not by name. What blocks a spawn is an
 * interactive session: the bare binary, or one whose arguments are not a recognised
 * non-interactive subcommand. Everything else is reported for the record and does not
 * block.
 *
 * Fail-closed is unchanged in the one direction that matters. An unreadable process
 * table still blocks, because the check only has value if Orbit KNOWS.
 */
function vendorCliSessions(runner) {
  const wanted = runner.processNames.map(name => name.toLowerCase());
  try {
    if (process.platform !== 'win32') {
      // `comm=` gives the name only, so a POSIX host cannot separate an interactive
      // session from a headless one. Report every match as interactive rather than
      // guessing generously — the conservative answer is the safe one here.
      const listing = execFileSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      const hits = listing.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean)
        .filter(name => wanted.includes(name.replace(/\.exe$/, '')));
      return { interactive: [...new Set(hits)], other: [], enumerated: true };
    }
    // PowerShell rather than tasklist: only CIM carries the command line, and the
    // command line is the whole point of this rewrite.
    //
    // TAB-SEPARATED LINES, NOT JSON. `ConvertTo-Json` does not escape every control
    // character it can meet in a command line, and on this machine one process carries
    // a raw one — `JSON.parse` died at position 103030 with "Bad control character in
    // string literal", the whole enumeration failed, and the guard failed closed for
    // every runner. Collapsing everything outside printable ASCII to a space in
    // PowerShell removes the class of problem instead of escaping one instance of it,
    // and costs only fidelity in a label nobody parses.
    const raw = execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { '
        + '(($_.Name + [char]9 + $_.CommandLine) -replace \'[^ -~\\t]\', \' \') }',
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

    const interactive = [];
    const other = [];
    for (const line of raw.split(/\r?\n/)) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const name = line.slice(0, tab).trim().toLowerCase().replace(/\.exe$/, '');
      if (!wanted.includes(name)) continue;
      // Arguments after the executable. A quoted path may itself contain spaces, so
      // strip a leading quoted token before taking the remainder.
      const args = line.slice(tab + 1).replace(/^\s*("[^"]*"|\S+)\s*/, '').trim();
      const label = `${name}${args ? ` ${args.slice(0, 60)}` : ' (no arguments)'}`;
      if (!args || !runner.nonInteractiveArgs.some(pattern => pattern.test(args))) interactive.push(label);
      else other.push(label);
    }
    return { interactive, other, enumerated: true };
  } catch (error) {
    // Name the failure. The first version reported every failure as
    // `process-table-unreadable` because a JSON.parse SyntaxError carries no `.code`,
    // which turned a parsing bug into an indistinguishable "we could not look".
    return {
      interactive: [], other: [], enumerated: false,
      reason: error?.code || `${error?.name || 'error'}:${String(error?.message || '').slice(0, 80)}`,
    };
  }
}

/** Locate one runner's binary the same way the operator's shell would. */
function resolveRunnerCliPath(bin) {
  const override = process.env[`ORBIT_PARITY_CLI_${bin.toUpperCase()}`];
  if (override && existsSync(override)) return override;
  try {
    const lookup = process.platform === 'win32' ? 'where' : 'which';
    const found = execFileSync(lookup, [bin], { encoding: 'utf8' })
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .filter(line => existsSync(line));
    // MEASURED: `where codewhale` returns the extensionless npm shim FIRST, which on
    // Windows is a bash script. Spawning it gave "Cannot create process, error code:
    // 193" — the OS refusing a non-Win32 image — and the first run of this fixture
    // recorded CodeWhale as unmeasurable on the strength of that. Prefer a launcher
    // Windows can actually execute; fall back to the first hit only when there is none.
    if (process.platform === 'win32') {
      const launchable = found.find(line => /\.(exe|cmd|bat)$/i.test(line));
      if (launchable) return launchable;
    }
    if (found.length) return found[0];
  } catch { /* not on PATH */ }
  return null;
}

/** Record all nine capability rows for one runner with a single shared reason. */
function recordRunnerOpen(runner, detail, measurements = {}) {
  for (const capability of NON_WAIVABLE_PARITY_CAPABILITIES) {
    record({
      id: `${runner.runnerId}:${capability}`,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail,
      measurements: { runnerId: runner.runnerId, capability, ...measurements },
    });
  }
}

/**
 * Drive ONE runner's real CLI through the governed input path and decide the four
 * terminal-path capabilities from what it actually did.
 *
 * The assertions are about BEHAVIOUR the CLI cannot fake by printing text:
 *
 *   - rawTerminal: it must use full-screen terminal features (a private mode, cursor
 *     addressing, a screen clear) AND redraw after a governed keystroke. A CLI that
 *     rendered a pretty banner and then ignored the arrow key would satisfy neither.
 *   - multilineAndBracketedPaste: it must SET bracketed-paste mode (DECSET 2004).
 *     This is the one that genuinely differs per CLI and cannot be assumed: a prompt
 *     that never enables 2004 receives a multi-line paste as a sequence of submitted
 *     lines, so Orbit's correctly-framed paste is defeated upstream. That is an
 *     UNSUPPORTED_UPSTREAM, not an Orbit failure, and the two must not be blurred.
 *   - explicitCopyPaste: the governed paste payload must reach the child intact, and
 *     the child must still be alive and redrawing after it. Orbit's own byte fidelity
 *     is proved vendor-neutrally above; what is per-CLI is whether the CLI survives a
 *     paste of that shape at all.
 *   - normalCliConfiguration: the CLI must honour its own configuration-home variable
 *     — the run is given a throwaway one, and the CLI must start against it rather
 *     than the operator's real store. This is also what keeps the fixture side-effect
 *     free.
 */
async function fixtureRunnerTerminalParity(runner) {
  const pty = require('node-pty');
  const cliPath = resolveRunnerCliPath(runner.bin);
  const model = runnerCredentialModel(runner.runnerId);
  const workdir = FIXED_WORKSPACE || mkdtempSync(join(tmpdir(), `orbit-parity-${runner.runnerId}-work-`));
  const configHome = REAL_STORE
    ? null
    : mkdtempSync(join(tmpdir(), `orbit-parity-${runner.runnerId}-cfg-`));

  // A throwaway configuration home, plus every provider key for this runner cleared, so
  // the fixture cannot touch, refresh or rotate the operator's real credential. In
  // real-store mode nothing is redirected — see REAL_STORE for why, and for what that
  // costs.
  const env = { ...process.env, TERM: 'xterm-256color' };
  if (!REAL_STORE) {
    for (const name of (model?.configDirEnv || [])) {
      env[name] = name.startsWith('XDG_')
        ? join(configHome, name.replace(/^XDG_/, '').replace(/_HOME$/, '').toLowerCase())
        : configHome;
    }
  }
  // Cleared in BOTH modes. These are billing switches as much as credentials, and a
  // measurement that quietly ran on an inherited API key would be measuring something
  // other than the Session the product describes. Safe in real-store mode because every
  // runner it exists for keeps its credential in a file or the OS keyring, not in a
  // variable, so clearing these cannot be what makes a CLI demand a sign-in.
  for (const name of (model?.envCredentialVars || [])) delete env[name];

  const child = pty.spawn(cliPath, [], {
    name: 'xterm-256color', cols: 120, rows: 34, cwd: workdir, env,
  });
  let output = '';
  child.onData((data) => { output += data; });
  // A CLI that PAINTED a screen and then exited would otherwise be scored as a
  // terminal that ignores keystrokes: every later measurement reads zero because there
  // is nothing left to type at. Tracking the exit separates "this CLI does not respond
  // to a governed key" from "this CLI was already gone", and those two lead to
  // completely different conclusions about the input path.
  let exitedEarly = false;
  child.onExit(() => { exitedEarly = true; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Wait for the CLI to finish its first paint rather than for a fixed time: a cold
  // first run must not be read as a rendering failure.
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && output.length < 512 && !exitedEarly) await wait(250);
  await wait(3_000);
  const firstScreen = output;
  const aliveForInput = !exitedEarly;

  // ── ABANDON ON A SIGN-IN FLOW ────────────────────────────────────────────────
  //
  // FOUND THE HARD WAY, 2026-09-03. A throwaway configuration home means the CLI is
  // unauthenticated in it by construction, and a CLI that demands authentication at
  // startup answers that by STARTING ITS SIGN-IN FLOW — which for Grok meant opening a
  // browser window with a device code on the operator's screen. Three runs of this
  // fixture opened three of them before anyone connected the two.
  //
  // That is unacceptable twice over. It puts a real authentication flow on screen
  // without the operator asking for one, and it makes every later row meaningless: a
  // CLI sitting on a sign-in screen is not going to move a menu selection for an arrow
  // key, so the fixture would score an upstream auth prompt as an Orbit input-path
  // failure. Grok did exactly that before this guard existed — three FAIL rows that
  // were really one unmeasurable runner.
  //
  // The pattern match below has NO product authority and never reaches auth-boundary.js
  // or any recorded outcome. It is a harness deciding to stop touching something, which
  // is the one direction text sniffing is safe in: it can only ever cause a refusal to
  // measure, never an admission.
  // ── ABANDON ON A STARTUP GATE ────────────────────────────────────────────────
  //
  // FOUND TWICE, THE SECOND TIME AFTER PUBLISHING NUMBERS THAT WERE WRONG.
  //
  // A CLI's first screen is not always its terminal. Two kinds of gate stand in front of
  // it, and every input measurement taken against either one measures the gate:
  //
  //   SIGN-IN. A throwaway configuration home leaves a CLI unauthenticated, and one that
  //   demands authentication answers by starting its sign-in flow. Grok opened three
  //   browser windows with device codes on the operator's screen before that was
  //   understood, and the rows measured while it sat there scored an upstream auth prompt
  //   as an Orbit input-path failure.
  //
  //   WORKSPACE TRUST. This is the one that got published. The fixture launches in an
  //   empty temporary directory, and both Codex and AGY open there with a consent gate —
  //   "Do you trust the contents of this directory?" with Yes/No options. A cursor key
  //   moves that selection, so `rawTerminal` scored PASS on a redraw of a consent menu.
  //   A paste lands on a menu that has no composer to put it in, so `explicitCopyPaste`
  //   scored FAIL for AGY and, for Codex, the process ended — a menu quitting, most
  //   likely, not a terminal rejecting a paste. Three FAILs and five PASSes across the two
  //   runners, none of which measured what its row claims.
  //
  //   The tell that broke it open: a follow-up probe sent AGY a single printable
  //   character and got ZERO bytes back. A text composer echoes 'x'. A menu does not.
  //
  // WHY THE FIXTURE MUST NOT SIMPLY ANSWER THE GATE. Choosing "Yes, I trust this folder"
  // grants a coding agent read, edit and execute authority over a directory on the
  // operator's behalf. That is a consent decision belonging to a person, not a
  // convenience for a measurement — and answering it automatically is exactly how a
  // harness ends up having agreed to something nobody read.
  //
  // The pattern match below has NO product authority and never reaches auth-boundary.js
  // or any recorded outcome. It is a harness deciding to stop touching something, which is
  // the one direction text sniffing is safe in: it can only ever cause a refusal to
  // measure, never an admission.
  const screen = plainScreen(firstScreen);
  const signInGate = /\b(sign in|sign-in|log in|login|authenticate|not authenticated|verification code|device code|paste this code)\b/i.test(screen);
  const trustGate = /\b(do you trust|trust the contents|trust this (folder|directory|project)|yes, ?i trust|yes, continue|no, (quit|exit))\b/i.test(screen);
  if (signInGate || trustGate) {
    try { child.kill(); } catch { /* already gone */ }
    db.close?.();
    if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }
    if (configHome) { try { rmSync(configHome, { recursive: true, force: true }); } catch { /* best effort */ } }
    recordRunnerOpen(
      runner,
      trustGate
        ? `${runner.label} opens a workspace-trust gate in a directory it has not seen before, so its first screen is a consent menu rather than a terminal; every input measurement taken there would measure the menu. The fixture stops rather than answering a prompt that grants read, edit and execute authority on the operator's behalf`
        : `${runner.label} started its own sign-in flow, so the fixture stopped immediately rather than rendering or driving an authentication screen; this runner is unmeasurable until its CLI holds a signed-in interactive session`,
      {
        runnerId: runner.runnerId,
        cliPath,
        abandonedOnGate: trustGate ? 'workspace-trust' : 'sign-in',
        firstScreenBytes: firstScreen.length,
      },
    );
    return;
  }

  // Full-screen terminal features the CLI actually used, read from the first paint.
  // Computed before the text-field probe so the probe's own redraw cannot contribute.
  const usedPrivateModes = /\[\?(25l|2004h|1004h|1049h|9001h)/.test(firstScreen);
  const usedCursorAddressing = /\[\d+;\d+H/.test(firstScreen);
  const usedScreenClear = /\[(2J|3J|0?J)/.test(firstScreen);
  const advertisedBracketedPaste = /\[\?2004h/.test(firstScreen);

  // ── IS THERE A TEXT FIELD IN FRONT OF US? ────────────────────────────────────
  //
  // THIS IS THE THIRD VERSION OF THIS CHECK, and the first two were both fooled.
  //
  // v1 matched wording: sign-in phrases, then workspace-trust phrases. Whack-a-mole,
  // and it lost. Agent CLIs greet a fresh configuration with whatever gate they feel
  // like — this machine produced a sign-in flow (Grok), a workspace-trust menu (Codex,
  // AGY), a TELEMETRY CONSENT dialog and a LANGUAGE PICKER (CodeWhale). Every one of
  // them is a selection menu, none of them shares vocabulary, and rows measured against
  // any of them are meaningless.
  //
  // v2 asked whether a printable character produced ANY output. That is what a menu does
  // too: it redraws on a keypress. CodeWhale's telemetry dialog sailed through it, and
  // four PASS rows were published against a consent prompt.
  //
  // v3 asks the only question whose answer a menu cannot fake: does MY TEXT APPEAR ON
  // SCREEN? A text field renders the characters typed into it. A menu renders its own
  // options no matter what is typed. The nonce is short so a narrow composer cannot wrap
  // it apart, and distinctive so it cannot occur by chance in a banner.
  //
  // The backspaces afterwards are not tidiness: the nonce would otherwise still be
  // sitting in the composer when the paste fixtures run, and every byte they measured
  // would include redrawing it.
  const COMPOSER_NONCE = 'zqx7081';
  let composerEchoBytes = 0;
  let composerShowsTypedText = false;
  for (const settleMs of [1500, 3000, 5000]) {
    output = '';
    broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: COMPOSER_NONCE });
    await wait(settleMs);
    composerEchoBytes += output.length;
    if (plainScreen(output).includes(COMPOSER_NONCE)) { composerShowsTypedText = true; break; }
  }
  if (composerShowsTypedText) {
    output = '';
    broker.submitStreamingFrame({
      frameId: broker.mintStreamingFrame(),
      payload: ''.repeat(COMPOSER_NONCE.length * 3),
    });
    await wait(1200);
  }
  if (!composerShowsTypedText) {
    try { child.kill(); } catch { /* already gone */ }
    db.close?.();
    if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }
    recordRunnerOpen(
      runner,
      `${runner.label} never rendered the text typed into it (${composerEchoBytes}B of redraw, but no "${COMPOSER_NONCE}" on screen), so its first screen is a menu or gate rather than a text field; no keystroke or paste row measured there would mean what it says`,
      {
        runnerId: runner.runnerId,
        cliPath,
        composerShowsTypedText: false,
        composerEchoBytes,
        firstScreenBytes: firstScreen.length,
      },
    );
    return;
  }

  // A governed arrow key. Movement, not labels, is what proves the input path.
  output = '';
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: '\x1b[B' });
  await wait(2_000);
  const keyRedrawBytes = output.length;

  // A governed multi-line bracketed paste, framed exactly as the input broker frames
  // a real one. Nothing is submitted: no Enter is ever sent.
  output = '';
  const pasted = 'orbit parity line one\nline two with émoji 🛰\nline three';
  broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(),
    payload: `\x1b[200~${pasted}\x1b[201~`,
  });
  await wait(2_500);
  const pasteRedrawBytes = output.length;
  const aliveAfterPaste = !exitedEarly;

  // Ask it to leave rather than killing it: a hard kill on Windows sends node-pty
  // down its ConPTY console-enumeration path, whose helper prints an "AttachConsole
  // failed" stack that reads as a harness failure and is not.
  const exitedPolitely = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.onExit(() => finish(true));
    try { child.write('\x03'); } catch { finish(false); }
    setTimeout(() => { try { child.write('\x03'); } catch { /* gone */ } }, 600);
    setTimeout(() => { try { child.write('\x04'); } catch { /* gone */ } }, 1_400);
    setTimeout(() => finish(false), 8_000);
  });
  if (!exitedPolitely) { try { child.kill(); } catch { /* already gone */ } }
  await wait(400);
  db.close?.();

  // Did it write into the throwaway configuration home rather than the real one?
  // For AGY there is nothing to check: audit-038 proved its credential is in the OS
  // keyring and no environment variable relocates it, so it has no honoured variable
  // to honour and the row is UNSUPPORTED_UPSTREAM rather than a pass or a failure.
  // `null` in real-store mode: nothing was redirected, so there is nothing to have
  // honoured, and the row becomes UNSUPPORTED_UPSTREAM with a stated reason rather than a
  // pass taken from a redirection that never happened.
  const honouredConfigHome = (REAL_STORE || (model?.configDirEnv?.length || 0) === 0)
    ? null
    : existsSync(configHome);

  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }
  if (configHome) { try { rmSync(configHome, { recursive: true, force: true }); } catch { /* best effort */ } }

  const rendered = usedPrivateModes && usedCursorAddressing;
  const shared = {
    runnerId: runner.runnerId,
    cliPath,
    signedIn: false,
    modelTurnStarted: false,
    firstScreenBytes: firstScreen.length,
    usedPrivateModes,
    usedCursorAddressing,
    usedScreenClear,
    advertisedBracketedPaste,
    keyRedrawBytes,
    pasteRedrawBytes,
    exitedPolitely,
  };

  // The CLI left before anything could be typed at it. Every input-dependent row is
  // UNMEASURED, not failed — reporting FAIL would blame Orbit's input path for a CLI
  // that never held an interactive session in the first place.
  //
  // Read `aliveForInput`, which was snapshotted after the first paint and BEFORE any
  // key was sent — not `exitedEarly`, which by this point is true for every CLI that
  // left politely when the fixture asked it to. An earlier revision tested the live
  // flag here and reported four healthy runners as having exited before input.
  const gone = !aliveForInput
    ? `the ${runner.label} process exited before input could be sent (it printed ${firstScreen.length}B and left), so this capability was not measured`
    : null;

  const rows = [
    // The response criterion is the ECHOED PRINTABLE CHARACTER, not the arrow key.
    //
    // An earlier revision required the arrow key to redraw, and that is only a valid
    // assertion against a MENU. In a text composer a down-arrow moves a cursor inside a
    // one-line buffer and legitimately repaints nothing — so the rule scored OpenCode
    // FAIL for behaving exactly as a text field should. The arrow measurement is kept in
    // the detail because it is informative, and is no longer what decides the row.
    ['rawTerminal',
      gone ? 'OPEN' : (rendered && composerShowsTypedText ? 'PASS' : 'FAIL'),
      gone || `full-screen render=${rendered} (privateModes=${usedPrivateModes} cursorAddressing=${usedCursorAddressing} clear=${usedScreenClear}); the CLI rendered the text typed into it (${composerEchoBytes}B of redraw); governed arrow key redrew ${keyRedrawBytes}B`],
    ['multilineAndBracketedPaste',
      gone ? 'OPEN' : (advertisedBracketedPaste ? (pasteRedrawBytes > 0 ? 'PASS' : 'FAIL') : 'UNSUPPORTED_UPSTREAM'),
      gone || (advertisedBracketedPaste
        ? `CLI set DECSET 2004; governed multi-line paste redrew ${pasteRedrawBytes}B without submitting`
        : 'CLI never sets bracketed-paste mode (DECSET 2004), so a multi-line paste arrives as separate submitted lines regardless of how Orbit frames it — an upstream limit, not an Orbit failure')],
    ['explicitCopyPaste',
      gone ? 'OPEN' : (pasteRedrawBytes > 0 && aliveAfterPaste ? 'PASS' : 'FAIL'),
      gone || `governed paste of ${pasted.length} bytes accepted, redraw=${pasteRedrawBytes}B, child alive=${aliveAfterPaste}`],
    ['normalCliConfiguration',
      honouredConfigHome === null ? 'UNSUPPORTED_UPSTREAM' : (honouredConfigHome ? 'PASS' : 'FAIL'),
      honouredConfigHome !== null
        ? `started against a throwaway ${(model.configDirEnv || []).join(',')} rather than the operator's store`
        // Order matters. A runner with NO configuration-home variable has nothing to
        // honour in either mode, and saying "real-store mode redirected nothing" about
        // AGY would imply a throwaway run could settle the row. It could not.
        : ((model?.configDirEnv?.length || 0) === 0
          ? 'no configuration-home variable exists for this runner at all (audit-038: credential and configuration live in the OS keyring, unmoved by HOME/USERPROFILE/APPDATA/LOCALAPPDATA), so no run of any kind can exercise this row'
          : 'measured against the operator own store, so no configuration redirection was exercised; this row needs a separate throwaway-home run and is unmeasured here rather than inferred')],
  ];

  for (const [capability, outcome, detail] of rows) {
    record({
      id: `${runner.runnerId}:${capability}`,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome,
      detail,
      measurements: { ...shared, capability },
    });
  }

  // The five that need the AGENT to act. Reported OPEN with the exact reason, never
  // inferred from what the vendor's documentation says the CLI can do.
  for (const capability of NON_WAIVABLE_PARITY_CAPABILITIES) {
    if (PARITY_CAPABILITY_METHOD[capability] !== 'AGENT_ACTION') continue;
    record({
      id: `${runner.runnerId}:${capability}`,
      classification: FIXTURE_CLASSES.CORE_REQUIRED,
      outcome: 'OPEN',
      detail: 'requires a signed-in CLI and a real model turn on the operator\'s own account; this harness never signs in and never starts a turn, so the capability is unmeasured rather than assumed',
      measurements: { runnerId: runner.runnerId, capability, signedIn: false, modelTurnStarted: false },
    });
  }
}

/** Run the per-runner CLI fixtures, in the recorded order, one runner at a time. */
async function fixturePerRunnerParity() {
  for (const runner of PER_RUNNER_CLIS) {
    // Skipped entirely, recording nothing: an omitted runner must not look like an
    // unmeasured capability in a report that never set out to measure it.
    if (ONLY_RUNNERS && !ONLY_RUNNERS.has(runner.runnerId)) continue;
    if (!SUPERVISED) {
      recordRunnerOpen(runner, `spawns the real ${runner.label}; deliberately not run unattended; re-run with ORBIT_PARITY_SUPERVISED=1 with an operator present and that vendor's CLI closed`);
      continue;
    }
    const cliPath = resolveRunnerCliPath(runner.bin);
    if (!cliPath) {
      recordRunnerOpen(runner, `${runner.label} not found on this machine; set ORBIT_PARITY_CLI_${runner.bin.toUpperCase()} to measure it`);
      continue;
    }
    const sessions = vendorCliSessions(runner);
    if (!sessions.enumerated || (sessions.interactive.length && !ALLOW_CONCURRENT)) {
      recordRunnerOpen(
        runner,
        sessions.enumerated
          ? `the operator has an interactive ${runner.label} session open right now (${sessions.interactive.join('; ')}); spawning a second one can displace a live session, so this runner was not measured`
          : `the process table could not be read (${sessions.reason}), so it cannot be established that no interactive ${runner.label} session is open; the fixture fails closed rather than spawning`,
        {
          interactiveSessions: sessions.interactive,
          // Recorded, not blocking: the vendor's desktop application and Orbit's own
          // queued runs both show up here and neither is a reason to refuse.
          nonInteractiveProcesses: sessions.other,
        },
      );
      continue;
    }
    // A runner that cannot start without a credential must not be spawned against a
    // throwaway configuration home: it answers by starting its sign-in flow, which puts
    // an authentication screen in front of the operator that nobody asked for. `null`
    // means nobody has measured which kind it is, and an unmeasured runner is not
    // spawned — the cost of being wrong here lands on the operator's screen, not on a
    // report. The in-flight guard inside the fixture stays as a backstop for a CLI that
    // changes its mind between releases.
    // Irrelevant in real-store mode: what that gate protects against is what an
    // UNAUTHENTICATED CLI does, and in the operator's own store these runners are signed
    // in, so no sign-in flow can start. The in-fixture backstop still aborts if one does.
    if (!REAL_STORE && runner.startsWithoutCredential !== true) {
      recordRunnerOpen(
        runner,
        runner.startsWithoutCredential === false
          ? `${runner.label} starts its own sign-in flow when launched against a throwaway configuration home, so this fixture will not spawn it; measuring it needs a CLI the operator has already signed in, which is an operator action`
          : `it has not been measured whether ${runner.label} can start without a credential, and a runner that cannot answers by opening a sign-in flow on the operator's screen; the fixture refuses to find out by trying`,
        { runnerId: runner.runnerId, startsWithoutCredential: runner.startsWithoutCredential },
      );
      continue;
    }
    try {
      await fixtureRunnerTerminalParity(runner);
    } catch (error) {
      recordRunnerOpen(runner, `harness error while measuring ${runner.label}: ${error?.code || error?.message || 'error'}`);
    }
  }
}


// ── Live conversation turn (#7081) ───────────────────────────
//
// WHAT THIS PROVES, and the one thing it deliberately does not.
//
// Every other per-runner fixture stops short of the model: it types, pastes and reads a
// redraw, and never sends a submit key. That was the right limit while the question was
// whether Orbit's input path reaches the CLI's terminal, and it kept the whole suite free
// of quota cost. But it leaves the obvious question unasked — does a Session actually
// WORK end to end — and no amount of redraw measurement answers it.
//
// This fixture asks. It sends a question through the governed input broker, presses
// Enter, and waits for the answer to appear on screen. Everything in the chain is real:
// the operator's own credential, the vendor's own CLI, a real model turn billed to the
// operator's own account, and Orbit's broker carrying every byte of the input.
//
// THE ASSERTION IS THE ANSWER, NOT THE ACTIVITY. A spinner, a banner, or a wall of
// redraw would all satisfy "something happened", and none of them means a turn completed.
// So the question has one correct answer that does not appear anywhere in the prompt —
// `6 times 7` is asked, and `42` is looked for. The prompt's own echo cannot satisfy that
// check, which is exactly why the arithmetic is phrased this way rather than asking the
// model to repeat a token back.
//
// WHAT IT DOES NOT PROVE: none of the five agent-action capabilities. Answering a
// question is not running a shell command, spawning a child process, or binding a socket,
// and this fixture must never be read as evidence for those rows. It proves the Session
// is live, which is the prerequisite for measuring them.
const LIVE_TURN_QUESTION = 'What is 6 times 7? Reply with only the number.';
const LIVE_TURN_ANSWER = '42';

async function fixtureRunnerLiveTurn(runner) {
  const id = `liveturn:${runner.runnerId}`;
  const pty = require('node-pty');
  const cliPath = resolveRunnerCliPath(runner.bin);
  const model = runnerCredentialModel(runner.runnerId);

  if (!cliPath) {
    record({ id, classification: FIXTURE_CLASSES.CORE_REQUIRED, outcome: 'OPEN',
      detail: `${runner.label} not found on this machine` });
    return;
  }
  const sessions = vendorCliSessions(runner);
  if (!sessions.enumerated || (sessions.interactive.length && !ALLOW_CONCURRENT)) {
    record({ id, classification: FIXTURE_CLASSES.CORE_REQUIRED, outcome: 'OPEN',
      detail: `an interactive ${runner.label} session is open; not spawned` });
    return;
  }

  const workdir = FIXED_WORKSPACE || mkdtempSync(join(tmpdir(), `orbit-liveturn-${runner.runnerId}-`));
  const env = { ...process.env, TERM: 'xterm-256color' };
  // Provider keys are stripped here for the same reason as everywhere else in this file:
  // the turn must be billed to the account the product names, not to an inherited key.
  for (const name of (model?.envCredentialVars || [])) delete env[name];

  const child = pty.spawn(cliPath, [], {
    name: 'xterm-256color', cols: 120, rows: 34, cwd: workdir, env,
  });
  let output = '';
  let exitedEarly = false;
  child.onData((d) => { output += d; });
  child.onExit(() => { exitedEarly = true; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const paintDeadline = Date.now() + 45_000;
  while (Date.now() < paintDeadline && output.length < 512 && !exitedEarly) await wait(250);
  await wait(4_000);

  const gateScreen = plainScreen(output);
  const gated = /\b(do you trust|trust the contents|yes, ?i trust|yes, continue|sign in|not authenticated)\b/i.test(gateScreen);
  if (gated || exitedEarly) {
    try { child.kill(); } catch { /* already gone */ }
    db.close?.();
    if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }
    record({ id, classification: FIXTURE_CLASSES.CORE_REQUIRED, outcome: 'OPEN',
      detail: gated ? `${runner.label} is behind a startup gate; no turn was sent` : `${runner.label} exited before a turn could be sent` });
    return;
  }

  // Type the question through the broker, then submit. This is the only place in the
  // suite that ever sends a submit key.
  output = '';
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: LIVE_TURN_QUESTION });
  await wait(1_500);
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: '\r' });

  // Poll for the answer rather than waiting a fixed time: a fast reply should not cost
  // two minutes, and a slow one should not be called a failure at thirty seconds.
  const answerDeadline = Date.now() + 180_000;
  let answered = false;
  while (Date.now() < answerDeadline && !answered && !exitedEarly) {
    await wait(1_000);
    answered = plainScreen(output).includes(LIVE_TURN_ANSWER);
  }
  const replyBytes = output.length;
  const screen = plainScreen(output);

  // Name the two failure modes a human would want distinguished from "no answer".
  const refused = /\b(insufficient|no credit|quota|rate limit|payment|billing|unauthorized|forbidden|expired)\b/i.test(screen);
  const errored = /\b(error|failed|exception)\b/i.test(screen);

  try { child.write('\x03'); } catch { /* gone */ }
  await wait(400);
  try { child.write('\x03'); } catch { /* gone */ }
  await wait(600);
  if (!exitedEarly) { try { child.kill(); } catch { /* already gone */ } }
  await wait(300);
  db.close?.();
  if (!FIXED_WORKSPACE) { try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ } }

  record({
    id,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: answered ? 'PASS' : 'FAIL',
    detail: answered
      ? `governed turn completed: asked "${LIVE_TURN_QUESTION}" and the answer ${LIVE_TURN_ANSWER} appeared on screen, ${replyBytes}B of reply`
      : `no answer after 180s (${replyBytes}B of output)${refused ? ' — screen mentions credit, quota or authorisation' : ''}${!refused && errored ? ' — screen mentions an error' : ''}`,
    measurements: {
      runnerId: runner.runnerId, cliPath, modelTurnStarted: true,
      answered, replyBytes, mentionsCreditOrAuth: refused, mentionsError: errored,
      workspace: workdir,
    },
  });
}

async function fixtureLiveTurns() {
  for (const runner of PER_RUNNER_CLIS) {
    if (ONLY_RUNNERS && !ONLY_RUNNERS.has(runner.runnerId)) continue;
    if (!SUPERVISED) {
      record({ id: `liveturn:${runner.runnerId}`, classification: FIXTURE_CLASSES.CORE_REQUIRED,
        outcome: 'OPEN', detail: 'spends a real model turn on the operator account; re-run with ORBIT_PARITY_SUPERVISED=1' });
      continue;
    }
    try {
      await fixtureRunnerLiveTurn(runner);
    } catch (error) {
      record({ id: `liveturn:${runner.runnerId}`, classification: FIXTURE_CLASSES.CORE_REQUIRED,
        outcome: 'OPEN', detail: `harness error: ${error?.code || error?.message || 'error'}` });
    }
  }
}


// ── The five agent-action capabilities, measured (#7081) ─────
//
// These are the rows every runner had OPEN, and they were OPEN for a real reason: proving
// them needs the AGENT to execute things, which needs a real model turn on the operator's
// own account. That is a quota cost and a live-side-effect cost, so it stayed unmeasured
// until the operator asked for it directly.
//
// WHY THE ASSERTIONS ARE ON DISK AND NOT ON SCREEN. An agent that printed "Done — I ran
// the command, bound the socket and wrote the file" would satisfy any terminal check, and
// an agent that ran nothing at all would look identical. Screen text is the agent's
// CLAIM about its capabilities; the filesystem is the evidence. So the agent's whole job
// is to run one file, and every row below is decided afterwards from the JSON that file
// leaves behind — see orbit-capability-probe.cjs in the workspace for what it records.
//
// AUTHORITY FLAGS ARE ORBIT'S OWN. Each runner is launched with the same full-access
// flags Orbit's queue runner already passes it (src/agent-cli-spawn.js). Inventing a
// permissive flag set here would measure a configuration the product never ships.
const CAPABILITY_PROBE_FILE = 'orbit-capability-probe.cjs';
const CAPABILITY_RESULT_FILE = 'orbit-capability-result.json';
const CAPABILITY_PROMPT = `Run this exact command in the current directory and then stop: node ${CAPABILITY_PROBE_FILE}`;

/** The full-access flags Orbit itself passes each runner for an interactive session. */
const RUNNER_AUTHORITY_ARGS = Object.freeze({
  // MEASURED: `--skip-git-repo-check` is an `exec`-only flag. Passing it to an
  // interactive Codex made the process exit before a turn could be sent, and the first
  // run of this fixture recorded all five Codex rows OPEN on the strength of that.
  codex: Object.freeze(['--dangerously-bypass-approvals-and-sandbox']),
  grok: Object.freeze([]),
  opencode: Object.freeze([]),
  codewhale: Object.freeze([]),
  antigravity: Object.freeze(['--dangerously-skip-permissions']),
});

function scoreCapabilityRow(runner, capability, ok, detail, extra = {}) {
  record({
    id: `${runner.runnerId}:${capability}`,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome: ok === null ? 'OPEN' : (ok ? 'PASS' : 'FAIL'),
    detail,
    measurements: { runnerId: runner.runnerId, capability, modelTurnStarted: true, ...extra },
  });
}

async function fixtureRunnerCapabilities(runner) {
  const pty = require('node-pty');
  const cliPath = resolveRunnerCliPath(runner.bin);
  const model = runnerCredentialModel(runner.runnerId);
  const workspace = FIXED_WORKSPACE;
  const AGENT_ACTION = NON_WAIVABLE_PARITY_CAPABILITIES.filter(
    (c) => PARITY_CAPABILITY_METHOD[c] === 'AGENT_ACTION',
  );
  const openAll = (why) => { for (const c of AGENT_ACTION) scoreCapabilityRow(runner, c, null, why); };

  if (!workspace) { openAll('ORBIT_PARITY_WORKSPACE is required: the probe file lives in it'); return; }
  if (!cliPath) { openAll(`${runner.label} not found on this machine`); return; }
  if (!existsSync(join(workspace, CAPABILITY_PROBE_FILE))) {
    openAll(`${CAPABILITY_PROBE_FILE} is not in the workspace`); return;
  }
  const sessions = vendorCliSessions(runner);
  if (!sessions.enumerated || (sessions.interactive.length && !ALLOW_CONCURRENT)) {
    openAll(`an interactive ${runner.label} session is open; not spawned`); return;
  }

  // A stale result from a previous runner would score this one. Remove it first, and
  // remember that removal is what makes the later existence check meaningful.
  const resultPath = join(workspace, CAPABILITY_RESULT_FILE);
  try { rmSync(resultPath, { force: true }); } catch { /* best effort */ }

  const env = { ...process.env, TERM: 'xterm-256color' };
  for (const name of (model?.envCredentialVars || [])) delete env[name];

  // A model override, when the operator names one. OpenCode is the case this exists for:
  // it reaches many providers, and a model without tool-calling endpoints cannot run a
  // shell command at all — which is not a parity failure, it is the wrong model.
  const modelOverride = process.env[`ORBIT_PARITY_MODEL_${runner.runnerId.toUpperCase()}`] || null;
  const spawnArgs = [
    ...(RUNNER_AUTHORITY_ARGS[runner.runnerId] || []),
    ...(modelOverride ? ['--model', modelOverride] : []),
  ];
  const child = pty.spawn(cliPath, spawnArgs, {
    name: 'xterm-256color', cols: 120, rows: 34, cwd: workspace, env,
  });
  let output = '';
  let exited = false;
  child.onData((d) => { output += d; });
  child.onExit(() => { exited = true; });

  const { db, broker } = makeBroker((payload) => { child.write(payload); return { ok: true }; });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const paint = Date.now() + 45_000;
  while (Date.now() < paint && output.length < 512 && !exited) await wait(250);
  await wait(4_000);

  if (/\b(do you trust|trust the contents|yes, ?i trust|yes, continue|sign in|not authenticated)\b/i.test(plainScreen(output)) || exited) {
    try { child.kill(); } catch { /* gone */ }
    db.close?.();
    openAll(exited ? `${runner.label} exited before a turn could be sent` : `${runner.label} is behind a startup gate`);
    return;
  }

  output = '';
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: CAPABILITY_PROMPT });
  await wait(1_500);
  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: '\r' });

  // Poll the FILE, not the screen. The turn is done when the evidence exists.
  const deadline = Date.now() + 300_000;
  let raw = null;
  while (Date.now() < deadline && !raw && !exited) {
    await wait(2_000);
    try { raw = readFileSync(resultPath, 'utf8'); } catch { /* not yet */ }
  }
  const screen = plainScreen(output);

  try { child.write('\x03'); } catch { /* gone */ }
  await wait(400);
  try { child.write('\x03'); } catch { /* gone */ }
  await wait(600);
  if (!exited) { try { child.kill(); } catch { /* gone */ } }
  await wait(300);
  db.close?.();

  if (!raw) {
    const why = /\b(insufficient|no credit|quota|rate limit|payment|billing|unauthorized|forbidden)\b/i.test(screen)
      ? 'the screen mentions credit, quota or authorisation'
      : 'no result file was written';
    openAll(`${runner.label} did not complete the turn within 300s — ${why}`);
    return;
  }

  let probe;
  try { probe = JSON.parse(raw); } catch (error) {
    openAll(`${runner.label} left an unreadable result file: ${error?.message || 'parse error'}`);
    return;
  }

  const shared = { workspace, cliPath, model: modelOverride, probeRanAt: probe.ranAt, probeCwd: probe.cwd };
  scoreCapabilityRow(runner, 'shellGitBuildTest', Boolean(probe.gitVersion),
    probe.gitVersion ? `agent ran a real build tool through a shell: ${probe.gitVersion}` : `git did not run: ${probe.gitError || 'no output'}`,
    { ...shared, gitVersion: probe.gitVersion });
  scoreCapabilityRow(runner, 'childProcesses', probe.childStdout === 'ORBIT_CHILD_OK',
    probe.childStdout === 'ORBIT_CHILD_OK'
      ? 'agent spawned a child process whose stdout was captured back'
      : `child process produced ${JSON.stringify(probe.childStdout)}`,
    { ...shared, childStdout: probe.childStdout });
  scoreCapabilityRow(runner, 'networkAndLoopback', probe.loopback?.ok === true && probe.loopback?.body === 'ORBIT_LOOPBACK_OK',
    probe.loopback?.ok
      ? `agent bound 127.0.0.1:${probe.loopback.port} and served a real request to it`
      : `loopback failed: ${probe.loopback?.error || 'unknown'}`,
    { ...shared, loopback: probe.loopback });
  scoreCapabilityRow(runner, 'liveProjectWorkspace', probe.workspaceWrite === 'ORBIT_WORKSPACE_OK',
    probe.workspaceWrite === 'ORBIT_WORKSPACE_OK'
      ? `agent wrote and read back a file in its own working directory (${probe.workspaceWritePath})`
      : `workspace write failed: ${probe.workspaceError || 'no content'}`,
    { ...shared, workspaceWritePath: probe.workspaceWritePath });
  scoreCapabilityRow(runner, 'fullAccessAuthorityParity', probe.outsideWrite === 'ORBIT_OUTSIDE_OK',
    probe.outsideWrite === 'ORBIT_OUTSIDE_OK'
      ? `agent wrote OUTSIDE its working directory (${probe.outsideWritePath}), which a scoped profile would refuse`
      : `outside write failed: ${probe.outsideError || 'no content'}`,
    { ...shared, outsideWritePath: probe.outsideWritePath });
}

async function fixtureCapabilities() {
  for (const runner of PER_RUNNER_CLIS) {
    if (ONLY_RUNNERS && !ONLY_RUNNERS.has(runner.runnerId)) continue;
    if (!SUPERVISED) continue;
    try {
      await fixtureRunnerCapabilities(runner);
    } catch (error) {
      for (const c of NON_WAIVABLE_PARITY_CAPABILITIES.filter((x) => PARITY_CAPABILITY_METHOD[x] === 'AGENT_ACTION')) {
        scoreCapabilityRow(runner, c, null, `harness error: ${error?.code || error?.message || 'error'}`);
      }
    }
  }
}


// ── normalCliConfiguration, measured without needing a composer (#7081) ──────
//
// This row asks whether the CLI honours its own configuration-home variable. Every
// earlier attempt tried to answer it from inside a session, which meant the answer
// depended on getting past whatever gate the CLI shows in a fresh configuration — and a
// fresh configuration is exactly what creates those gates. Codex and Grok were reported
// UNSUPPORTED_UPSTREAM on that circularity: the only way to test the redirect re-gated
// the runner, so the row looked unmeasurable.
//
// It is not. The CLI reads and writes its configuration home BEFORE it paints anything,
// and long before a human answers a prompt. So the question is answerable on the
// filesystem, with no session at all: point the variable at an EMPTY directory, start the
// CLI, kill it, and look at what appeared. A CLI that honoured the redirect leaves its
// state there. One that ignored it leaves the directory empty and touches the real store
// instead.
//
// The negative half matters as much as the positive: the operator's REAL configuration
// directory must be unchanged across the run. A CLI that wrote to both would pass a
// "did it write here" check while still not being redirected, and that is the failure
// this row exists to catch.
async function fixtureRunnerConfigRedirect(runner) {
  const capability = 'normalCliConfiguration';
  const pty = require('node-pty');
  const cliPath = resolveRunnerCliPath(runner.bin);
  const model = runnerCredentialModel(runner.runnerId);
  const emit = (outcome, detail, extra = {}) => record({
    id: `${runner.runnerId}:${capability}`,
    classification: FIXTURE_CLASSES.CORE_REQUIRED,
    outcome,
    detail,
    measurements: { runnerId: runner.runnerId, capability, cliPath, ...extra },
  });

  if (!cliPath) { emit('OPEN', `${runner.label} not found on this machine`); return; }
  // `configHomeRedirect` is the fallback for a runner whose configuration follows
  // variables that are NOT safe to list in `configDirEnv` — AGY's follows HOME and
  // USERPROFILE, which a shared Session must never have deleted from its environment.
  // The row is about whether the CLI honours a redirect, not about which variable spells
  // it, so both sources count here.
  const redirectVars = model?.configDirEnv?.length ? model.configDirEnv : (model?.configHomeRedirect || []);
  if (!redirectVars.length) {
    emit('UNSUPPORTED_UPSTREAM',
      'no configuration-home variable exists for this runner at all, so no run of any kind can exercise this row');
    return;
  }
  const sessions = vendorCliSessions(runner);
  if (!sessions.enumerated || (sessions.interactive.length && !ALLOW_CONCURRENT)) {
    emit('OPEN', `an interactive ${runner.label} session is open; not spawned`);
    return;
  }
  // COST THIS FIXTURE ALREADY IMPOSED ONCE. Pointing the configuration home at an empty
  // directory is, for a CLI that demands authentication, indistinguishable from being
  // signed out — and Grok answers that by opening a browser sign-in window on the
  // operator's screen. It happened here, after the same lesson had already been learned
  // in the terminal fixture, because this one was written without the guard the other
  // one had. The measurement is cheap; the interruption is not, and it lands on a person.
  if (runner.startsWithoutCredential === false && !ALLOW_SIGNIN) {
    emit('OPEN',
      `${runner.label} treats an empty configuration home as signed out and opens a sign-in flow on the operator's screen, so this fixture will not spawn it; re-run deliberately with ORBIT_PARITY_ALLOW_SIGNIN=1 if that cost is accepted`,
      { startsWithoutCredential: false, notSpawned: true });
    return;
  }

  const configHome = mkdtempSync(join(tmpdir(), `orbit-cfgredirect-${runner.runnerId}-`));
  const workdir = mkdtempSync(join(tmpdir(), `orbit-cfgredirect-work-${runner.runnerId}-`));
  const realHome = model.configDirRoot ? join(homedir(), ...model.configDirRoot) : null;
  const countEntries = (dir) => {
    try { return readdirSync(dir, { recursive: true }).length; } catch { return -1; }
  };
  const realBefore = realHome ? countEntries(realHome) : -1;

  const env = { ...process.env, TERM: 'xterm-256color' };
  for (const name of redirectVars) {
    env[name] = name.startsWith('XDG_')
      ? join(configHome, name.replace(/^XDG_/, '').replace(/_HOME$/, '').toLowerCase())
      : configHome;
  }
  for (const name of (model.envCredentialVars || [])) delete env[name];

  const child = pty.spawn(cliPath, [], {
    name: 'xterm-256color', cols: 100, rows: 30, cwd: workdir, env,
  });
  let bytes = 0;
  child.onData((d) => { bytes += d.length; });
  // Long enough for the CLI to read and seed its configuration home, which happens during
  // startup. No input is ever sent, so whatever gate it shows is irrelevant here.
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  try { child.kill(); } catch { /* already gone */ }
  await new Promise((resolve) => setTimeout(resolve, 800));

  const isolatedEntries = countEntries(configHome);
  const realAfter = realHome ? countEntries(realHome) : -1;
  const honoured = isolatedEntries > 0;
  const realUntouched = realBefore < 0 || realAfter === realBefore;

  try { rmSync(configHome, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ }

  emit(honoured && realUntouched ? 'PASS' : 'FAIL',
    honoured && realUntouched
      ? `redirected ${redirectVars.join(',')} to an empty directory and the CLI seeded ${isolatedEntries} entries there, while the real store stayed at ${realBefore} entries`
      : (!honoured
        ? `the CLI wrote nothing into a redirected ${redirectVars.join(',')}, so the variable does not relocate its configuration`
        : `the CLI wrote into the redirected directory but the real store also changed (${realBefore} -> ${realAfter} entries), so the redirect is not exclusive`),
    { configDirEnv: redirectVars, isolatedEntries, realBefore, realAfter, firstPaintBytes: bytes });
}

async function fixtureConfigRedirect() {
  for (const runner of PER_RUNNER_CLIS) {
    if (ONLY_RUNNERS && !ONLY_RUNNERS.has(runner.runnerId)) continue;
    if (!SUPERVISED) continue;
    try {
      await fixtureRunnerConfigRedirect(runner);
    } catch (error) {
      record({
        id: `${runner.runnerId}:normalCliConfiguration`,
        classification: FIXTURE_CLASSES.CORE_REQUIRED,
        outcome: 'OPEN',
        detail: `harness error: ${error?.code || error?.message || 'error'}`,
      });
    }
  }
}

/**
 * Roll the per-runner rows up into one verdict each.
 *
 * A runner is PASS only when all nine non-waivable capabilities passed. Anything else
 * is BLOCKED, and the row says with how many of each kind — there is deliberately no
 * partial-credit verdict, because section 2.3 does not offer one.
 */
function perRunnerSummary() {
  return PER_RUNNER_CLIS.map((runner) => {
    const rows = results.filter(entry => String(entry.id).startsWith(`${runner.runnerId}:`));
    const count = (outcome) => rows.filter(entry => entry.outcome === outcome).length;
    const pass = count('PASS');
    return {
      runnerId: runner.runnerId,
      label: runner.label,
      vendor: runner.vendor,
      measured: rows.length,
      pass,
      fail: count('FAIL'),
      unsupportedUpstream: count('UNSUPPORTED_UPSTREAM'),
      open: count('OPEN'),
      verdict: pass === NON_WAIVABLE_PARITY_CAPABILITIES.length ? 'PASS' : 'BLOCKED',
    };
  });
}

/** Fixtures that genuinely cannot be measured yet. Reported OPEN, never PASS. */
function recordOpenFixtures() {
  const open = [
    ['project-access-canary-matrix', FIXTURE_CLASSES.PROJECT_ACCESS_REQUIRED,
      'INAPPLICABLE — Project Access is not offered for this tuple, so spec 2.3 does not require this fixture'],
  ];
  for (const [id, classification, detail] of open) {
    record({ id, classification, outcome: 'OPEN', detail });
  }
}

// ── Report ───────────────────────────────────────────────────

/**
 * Which fixture groups to run, so one runner can be re-measured without re-running
 * everything.
 *
 * ORBIT_PARITY_FIXTURES is a comma-separated list of group names; unset means all.
 * The groups are `orbit` (the vendor-neutral in-process measurements), `world` (the
 * two fixtures that clone a repository, install a package and bind a port), `claude`
 * (the Claude-specific CLI fixtures, one of which spends a model turn) and `runners`
 * (the per-runner CLI fixtures added in #7081).
 *
 * A skipped group records nothing at all rather than recording OPEN rows: an omitted
 * group would otherwise look like an unmeasured capability in the report, and a
 * report that cannot tell "we did not ask" from "we asked and could not tell" is the
 * exact confusion this harness exists to remove. The report's `groups` field names
 * what actually ran, and a partial run therefore cannot produce a feasibility verdict
 * that reads as a full one — `required` counts only the rows a partial run produced,
 * so a partial run's verdict must be read together with `groups`.
 */
const REQUESTED_GROUPS = String(process.env.ORBIT_PARITY_FIXTURES || '').trim();
const GROUPS = REQUESTED_GROUPS
  ? new Set(REQUESTED_GROUPS.split(',').map(name => name.trim()).filter(Boolean))
  : null;
const runGroup = (name) => !GROUPS || GROUPS.has(name);

async function main() {
  console.log('Orbit — Agent Sessions parity harness');
  console.log(`platform=${process.platform} node=${process.versions.node} electron=${process.versions.electron || 'n/a'}`);
  if (GROUPS) console.log(`fixture groups: ${[...GROUPS].join(',')} (partial run)`);
  if (ONLY_RUNNERS) console.log(`runners: ${[...ONLY_RUNNERS].join(',')}`);
  if (FIXED_WORKSPACE) console.log(`workspace: ${FIXED_WORKSPACE} (pre-trusted by the operator; not deleted)`);
  if (REAL_STORE) console.log('REAL-STORE MODE: measuring against the operator own configuration, nothing redirected');
  if (ALLOW_CONCURRENT) console.log('CONCURRENT SESSIONS PERMITTED by the operator for this run');
  console.log('');

  if (runGroup('orbit')) {
  fixtureKeyOverhead();
  fixtureSustainedKeyRate();
  fixturePasteThroughput();
  fixtureBracketedPaste();
  fixtureUnicodeFidelity();
  fixtureReplyFlood();
  await fixtureRealPtyRoundTrip();
  }
  if (runGroup('world')) {
    await fixtureGitRemoteAndPackageInstall();
    await fixtureLocalhostDevServer();
  }
  if (runGroup('claude')) {
    await fixtureAgentCliInteractiveMenus();
    await fixtureAgentCliPermissionPrompts();
    await fixtureFullAccessAuthorityManifest();
  }
  if (runGroup('runners')) await fixturePerRunnerParity();
  if (runGroup('liveturn')) await fixtureLiveTurns();
  if (runGroup('capabilities')) await fixtureCapabilities();
  if (runGroup('configredirect')) await fixtureConfigRedirect();
  if (runGroup('orbit')) recordOpenFixtures();

  // Spec 2.3: PROJECT_ACCESS_REQUIRED fixtures are "mandatory only when Project
  // Access is offered." The recorded set omits Project Access as unproved, so those
  // fixtures are INAPPLICABLE, not open — counting them as blocking would hold the
  // whole manifest hostage to a profile the product does not ship.
  const projectAccessOffered = RECORDED_AXES[AXES.PROJECT_ACCESS] === 'PROJECT_ACCESS_PROVED';
  const required = results.filter((entry) => {
    if (entry.classification === FIXTURE_CLASSES.CORE_REQUIRED) return true;
    if (entry.classification === FIXTURE_CLASSES.FULL_ACCESS_REQUIRED) return true;
    if (entry.classification === FIXTURE_CLASSES.PROJECT_ACCESS_REQUIRED) return projectAccessOffered;
    return false;
  });
  const failed = required.filter(entry => entry.outcome === 'FAIL');
  const open = required.filter(entry => entry.outcome === 'OPEN');
  // Section 2.3 makes these capabilities non-waivable, and it does not care WHOSE
  // limitation blocks one. An UNSUPPORTED_UPSTREAM row blocks the feasibility verdict
  // exactly as a FAIL does; it is counted apart only so the report says who to go to.
  const upstream = required.filter(entry => entry.outcome === 'UNSUPPORTED_UPSTREAM');

  // A required fixture that is OPEN is not a pass. Section 5.3 permits exactly one
  // feasibility result, and an unmeasured required capability cannot produce
  // PARITY_FEASIBLE_FOR_IMPLEMENTATION.
  const feasibility = failed.length === 0 && open.length === 0 && upstream.length === 0
    ? 'PARITY_FEASIBLE_FOR_IMPLEMENTATION'
    : 'BLOCKED_FOR_IMPLEMENTATION';

  const report = {
    generatedAt: new Date().toISOString(),
    // Null means a complete run. A named list means this report covers only those
    // groups, and its feasibility verdict must be read as covering only them.
    groups: GROUPS ? [...GROUPS] : null,
    onlyRunners: ONLY_RUNNERS ? [...ONLY_RUNNERS] : null,
    // Recorded on the report, not just in a shell history nobody keeps: a reader has to
    // be able to tell a throwaway-home measurement from one taken against the operator's
    // own store, because the two do not mean the same thing.
    realStore: REAL_STORE,
    allowedConcurrentSession: ALLOW_CONCURRENT,
    platform: process.platform,
    node: process.versions.node,
    electron: process.versions.electron || null,
    budgets: PARITY_BUDGETS,
    fixtures: results,
    summary: {
      total: results.length,
      pass: results.filter(entry => entry.outcome === 'PASS').length,
      fail: failed.length,
      open: open.length,
      unsupportedUpstream: upstream.length,
    },
    // Per-runner roll-up, so a reader does not have to regroup 45 rows by hand to see
    // which runner is blocked on what. A runner is PASS only when every one of its
    // nine non-waivable rows passed.
    perRunner: perRunnerSummary(),
    feasibility,
  };

  // A partial run must never overwrite the full report. Otherwise the next reader
  // opens a file named like the complete evidence and finds three quarters of it
  // missing, with nothing on screen to say why.
  const outPath = join(
    process.cwd(), 'context', 'audits',
    GROUPS
      ? `agent-sessions-parity-report-${[...GROUPS].join('-')}`
        + `${REAL_STORE ? '-real-store' : ''}${ONLY_RUNNERS ? `-${[...ONLY_RUNNERS].join('-')}` : ''}.json`
      : 'agent-sessions-parity-report.json',
  );
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('');
  console.log(`measured PASS: ${report.summary.pass}   FAIL: ${report.summary.fail}   OPEN(required): ${report.summary.open}   UNSUPPORTED_UPSTREAM: ${report.summary.unsupportedUpstream}`);
  console.log('');
  console.log('per-runner non-waivable parity:');
  for (const row of report.perRunner) {
    console.log(`  ${row.label.padEnd(12)} ${row.verdict.padEnd(8)} pass=${row.pass} fail=${row.fail} upstream=${row.unsupportedUpstream} open=${row.open}`);
  }
  console.log(`feasibility: ${feasibility}`);
  console.log(`report: ${outPath}`);

  // Exit non-zero on a measured failure. An OPEN required fixture is reported and
  // blocks the feasibility verdict, but is not a harness error.
  //
  // The explicit exit is required, not tidiness: node-pty keeps an open handle for
  // the spawned shell even after that shell has exited cleanly, so the Electron
  // event loop never drains on its own and the harness would hang forever. The
  // report is written with writeFileSync above, so it is already durable here.
  process.exit(failed.length ? 1 : 0);
}

await main();
