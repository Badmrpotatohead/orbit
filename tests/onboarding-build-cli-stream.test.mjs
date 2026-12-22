// O3 - "CLI tab is not a viewable experience."
//
// Guided onboarding tells the user to watch their first build in the CLI pane. The
// field report: "Log unavailable" five times over, "Terminal connection:
// reconnecting", "PID -", "Subscribers 0", "Reconnects 0". The user's own history is
// the decisive clue - it USED to show something, "basically just repeating the
// agent's prompt".
//
// It did. The path executeQubicThemedBuild replaced (executeFlashFallback) seeded a
// durable log file with "--- PROMPT ---\n<prompt>\n\n--- RESPONSE ---" and registered
// it as the session's logPath. The CLI pane paints from exactly one source -
// /agent/logs/:slug/stream, which tails that file - so the pane showed the prompt and
// then the streamed response. #1258 added executeQubicThemedBuild as a queue-dispatch
// fast path that intercepts the onboarding build BEFORE the fallback, and it emitted
// its output only as broadcastDeployEvent({type:'output'}) deploy events, which reach
// the /events hub and nothing else. No log file, no publishToCliStream. The pane had
// literally nothing to tail.
//
// The output itself was always real (theme summary, keys applied/dropped, warnings,
// bytes written - all read off the merge result), so this is a wiring bug, not a
// missing stream. These tests pin the wiring, and pin that the pane can still tell
// apart the endings 9df873967 proved are different - in particular a run whose
// terminal write was refused and which never settled.
//
// src/server.js is ~75k lines and boots a server on import, so the pure helper is
// lifted out of an anchored region and the non-extractable wiring is asserted against
// the source text (same technique as
// tests/apollo-onboarding-build-settlement-gate.test.mjs). The dashboard helper is
// lifted by string slicing (same technique as tests/apollo-toolchip-outcome.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
const dashboardSource = readFileSync(join(ROOT, 'src', 'dashboard.html'), 'utf8');

// ── The wiring: does the onboarding build produce a stream at all? ──────────

function themedBuildRegion() {
  const start = serverSource.indexOf('async function executeQubicThemedBuild(');
  assert.notEqual(start, -1, 'executeQubicThemedBuild not found in src/server.js');
  const end = serverSource.indexOf('async function executeBuildEntry(', start);
  assert.ok(end > start, 'end of executeQubicThemedBuild not found');
  return serverSource.slice(start, end);
}

const themedBuild = themedBuildRegion();

test('the themed build writes a durable prompt log - the pane has exactly one paint source', () => {
  // /agent/logs/:slug/stream tails this file. Without it the pane can only report
  // "Log unavailable", no matter how healthy the build is.
  assert.ok(/createPromptLogWriter\(/.test(themedBuild), 'themed build must create a durable prompt log');
});

test('the log is registered as the session logPath, so the live tail can find it', () => {
  // _streamSessionLog reads proc.logPath off activeCodeProcesses for a live session.
  const registration = themedBuild.slice(
    themedBuild.indexOf('activeCodeProcesses.set(sessionId, {'),
    themedBuild.indexOf('broadcastDeployEvent({ type: \'queue-updated\''),
  );
  assert.ok(registration.length > 0, 'process registration block not found');
  assert.ok(/logPath:/.test(registration), 'the session entry must carry its logPath');
});

test('the log path is persisted on the row, so replay works after the process is tombstoned', () => {
  // Once the run ends the process record is tombstoned and deleted; the pane then
  // resolves the log through getPromptLogPath(queueRowId).
  assert.ok(/queueSetPromptLogPath\(row\.id,/.test(themedBuild), 'the log path must be persisted on the queue row');
});

test('every line the build emits reaches the log, not only the deploy-event hub', () => {
  // The regression was output that existed but went somewhere the pane does not read.
  // A bare broadcastDeployEvent type:'output' in this function is that bug returning.
  // The emitter's own body is the one legitimate deploy broadcast: it forwards the
  // bare `data` it was handed and appends the same bytes to the log. Anything else
  // emitting type:'output' has bypassed the log.
  const strayBroadcasts = themedBuild
    .split('\n')
    .filter(line => /broadcastDeployEvent\(\{\s*type:\s*'output'/.test(line))
    .filter(line => !/sessionId,\s*data\s*\}\);\s*$/.test(line));
  assert.deepEqual(strayBroadcasts, [], 'build output must go through the log-writing emitter');
  assert.ok(/const _emit = \(data\) => \{/.test(themedBuild), 'the emitter must be the log-writing one');
});

// ── The endings: the pane must not read the same for all of them ───────────

const BEGIN = '// [orbit-test-anchor: qubic-build-settlement]';
const END = '// [/orbit-test-anchor: qubic-build-settlement]';

async function loadClosingLines() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(start !== -1 && end > start, 'qubic-build-settlement anchored region missing');
  const body = serverSource.slice(start + BEGIN.length, end);
  assert.match(body, /function qubicBuildStreamClosingLines\(/, 'qubicBuildStreamClosingLines must live in the anchored region');
  const dir = mkdtempSync(join(tmpdir(), 'orbit-qubic-cli-stream-'));
  const file = join(dir, 'closing-lines.mjs');
  writeFileSync(file, `${body}\nexport { qubicBuildStreamClosingLines, resolveQubicBuildSettlement };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

const { qubicBuildStreamClosingLines, resolveQubicBuildSettlement } = await loadClosingLines();
const closingText = (settlement) => qubicBuildStreamClosingLines(settlement).join('');

test('the three endings print three different things', () => {
  const shipped = closingText(resolveQubicBuildSettlement({ observedStatus: 'completed' }));
  const failed = closingText(resolveQubicBuildSettlement({ observedStatus: 'failed' }));
  const unsettled = closingText(resolveQubicBuildSettlement({ observedStatus: 'running' }));
  assert.notEqual(shipped, failed);
  assert.notEqual(failed, unsettled);
  assert.notEqual(shipped, unsettled);
});

test('the observed live refusal: row still reads running, so the pane claims neither outcome', () => {
  // q1/qubic, 22:43:23 - terminal write refused
  // (publication-writer-gate-identity_contradiction), row read 'running' for 85 more
  // minutes. The pane must say that, not "completed".
  const text = closingText(resolveQubicBuildSettlement({ observedStatus: 'running' }));
  assert.match(text, /NOT settled/);
  assert.match(text, /reads: running/, 'the pane must show the status it actually read back');
  assert.doesNotMatch(text, /settled: completed/);
  assert.doesNotMatch(text, /settled: failed/);
  assert.match(text, /not a claim that it\nfailed|not a claim that it failed/, 'unsettled must refuse the failure claim too');
});

test('an unreadable row is reported as unreadable, never rounded to an outcome', () => {
  const text = closingText(resolveQubicBuildSettlement({}));
  assert.match(text, /NOT settled/);
  assert.match(text, /could not be read back/);
});

test('only a genuinely settled row prints a settled ending', () => {
  assert.match(closingText(resolveQubicBuildSettlement({ observedStatus: 'completed' })), /Run settled: completed/);
  assert.match(closingText(resolveQubicBuildSettlement({ observedStatus: 'cancelled' })), /Run settled: failed/);
});

// ── The pane: six situations, six answers ──────────────────────────────────

function loadPaneState() {
  const begin = '// [orbit-test-anchor: cli-pane-stream-state]';
  const finish = '// [/orbit-test-anchor: cli-pane-stream-state]';
  const start = dashboardSource.indexOf(begin);
  const end = dashboardSource.indexOf(finish);
  assert.ok(start !== -1 && end > start, 'cli-pane-stream-state anchored region missing from dashboard.html');
  const region = dashboardSource.slice(start + begin.length, end);
  return new Function(`${region}; return _cliPaneStreamState;`)();
}

const paneState = loadPaneState();

const LIVE = { inventoryAnswered: true, sessionKnown: true, hadOutput: true };

test('no run, starting, live, broken stream, finished and never-settled are six answers', () => {
  const states = [
    paneState({ inventoryAnswered: true, sessionKnown: false }).state,
    paneState({ inventoryAnswered: true, sessionKnown: true, hadOutput: false }).state,
    paneState(LIVE).state,
    paneState({ ...LIVE, streamError: 'Log unavailable.' }).state,
    paneState({ ...LIVE, lifecycleTerminal: true }).state,
    paneState({ ...LIVE, inventoryGapProbes: 3 }).state,
  ];
  assert.deepEqual(states, ['no-run', 'starting', 'live', 'stream-broken', 'finished', 'unsettled']);
  assert.equal(new Set(states).size, 6, 'the six situations must not collapse into fewer states');
});

test('a dropped stream on a live run never says the run is gone', () => {
  const s = paneState({ ...LIVE, streamError: 'Log file not found: /x/y.log' });
  assert.equal(s.state, 'stream-broken');
  assert.match(s.headline, /run may still be alive/i);
  assert.match(s.detail, /Log file not found/, 'the server message is kept as detail, not as the verdict');
});

test('an unreadable process inventory is reported as our blindness, not as an absent run', () => {
  const s = paneState({ inventoryAnswered: false, sessionKnown: true });
  assert.equal(s.state, 'stream-broken');
  assert.match(s.headline, /could not read its process inventory/i);
  assert.doesNotMatch(s.headline, /no code session/i);
});

test('a run that left an answered inventory without settling stops being called reconnecting', () => {
  // This is the O1 shape at the pane: the row never reported a terminal result. The
  // old pane said "Reconnecting" indefinitely, which reads as "nothing is wrong".
  const s = paneState({ ...LIVE, inventoryGapProbes: 3 });
  assert.equal(s.state, 'unsettled');
  assert.notEqual(s.label, 'Reconnecting');
  assert.match(s.headline, /without reporting a result/i);
  assert.match(s.detail, /neither|nothing here says it succeeded/i);
});

test('one inventory miss is still a race, not a verdict', () => {
  assert.equal(paneState({ ...LIVE, inventoryGapProbes: 1 }).state, 'live');
});

test('a finished run with no stored output blames the log, not the run', () => {
  const s = paneState({ inventoryAnswered: true, sessionKnown: true, hadOutput: false, lifecycleTerminal: true });
  assert.equal(s.state, 'finished');
  assert.match(s.headline, /no stored output/i);
});

test('the pane no longer answers everything with a flat "Log unavailable"', () => {
  const line = dashboardSource.split('\n').find(l => l.includes("const message = evt.message || 'Log unavailable'"));
  assert.equal(line, undefined, 'the error branch must resolve a state instead of printing the server message as the verdict');
});
