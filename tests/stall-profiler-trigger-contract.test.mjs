import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// scripts/stall-profiler-trigger.mjs is a standalone CLI watcher (same family
// as scripts/capture-boot-cpu-profile.mjs) that has real side effects: it
// polls a live /health endpoint and opens a websocket to a live V8 inspector.
// It intentionally exports nothing importable, so — like the source-shape
// assertions already used for the sibling renderer-soak fixtures in
// tests/performance-recovery-authority-contract-6608.test.mjs — this pins the
// script's contract by asserting on its source text rather than executing it.
const SOURCE = readFileSync(new URL('../scripts/stall-profiler-trigger.mjs', import.meta.url), 'utf8');

test('Prompt: stall-profiler-trigger polls the documented health endpoint and inspector port', () => {
  assert.match(SOURCE, /HEALTH_URL\s*=\s*argOf\('health-url',\s*'http:\/\/localhost:4853\/health'\)/);
  assert.match(SOURCE, /PORT\s*=\s*Number\(argOf\('port',\s*9230\)\)/);
  assert.match(SOURCE, /127\.0\.0\.1:\$\{PORT\}\/json\/list/);
});

test('Prompt: trigger condition covers both a timed-out health probe and a fresh unattributed/gc-gap stall >= 5s', () => {
  // Condition 1: a health probe that never resolves inside its timeout window
  // is itself a trigger (the loop is blocked right now).
  assert.match(SOURCE, /probe\.timedOut/);
  assert.match(SOURCE, /AbortSignal\.timeout\(HEALTH_TIMEOUT_MS\)/);

  // Condition 2: eventLoop.lastStall.durationMs >= stall-ms (default 5000)
  // with an unattributed/gc-gap attribution.
  assert.match(SOURCE, /STALL_TRIGGER_MS\s*=\s*Number\(argOf\('stall-ms',\s*5000\)\)/);
  assert.match(SOURCE, /probe\.body\?\.eventLoop\?\.lastStall/);
  assert.match(SOURCE, /durationMs\s*>=\s*STALL_TRIGGER_MS/);
  assert.match(SOURCE, /isUnattributedStall\(stall\)/);
  assert.match(SOURCE, /UNATTRIBUTED_SOURCES\s*=\s*new Set\(\['unattributed',\s*'gc-gap'\]\)/);
  assert.match(SOURCE, /'unattributed-main-loop'/);

  // A stall already reacted to must not re-trigger a second capture.
  assert.match(SOURCE, /isFresh/);
});

test('Prompt: on trigger it attaches to the inspector via Profiler.enable/start, with retry while blocked', () => {
  assert.match(SOURCE, /Profiler\.enable/);
  assert.match(SOURCE, /Profiler\.start/);
  assert.match(SOURCE, /Profiler\.stop/);
  assert.match(SOURCE, /attachWithRetries/);
  // Retry cadence: every 500ms per the hard-case handling requirement.
  assert.match(SOURCE, /await sleep\(500\)/);
});

test('Prompt: recording runs for min(60s, until health recovers + 5s) and reports during-vs-after attach timing', () => {
  assert.match(SOURCE, /hardCapMs\s*=\s*60_000/);
  assert.match(SOURCE, /Date\.now\(\)\s*-\s*recoveredAtMs\s*>=\s*5000/);
  assert.match(SOURCE, /stillBlocked \? 'DURING' : 'AFTER'/);
});

test('Prompt: writes the captured profile under .orbit/tmp with a stall-<timestamp>.cpuprofile name', () => {
  assert.match(SOURCE, /OUT_DIR\s*=\s*argOf\('out-dir',\s*join\('\.orbit',\s*'tmp'\)\)/);
  assert.match(SOURCE, /`stall-\$\{stamp\}\.cpuprofile`/);
  assert.match(SOURCE, /mkdirSync\(OUT_DIR,\s*\{\s*recursive:\s*true\s*\}\)/);
});

test('Prompt: prints a one-line-per-frame summary of the top 5 self-time frames', () => {
  assert.match(SOURCE, /function topSelfFrames\(profile,\s*n\s*=\s*5\)/);
  assert.match(SOURCE, /topSelfFrames\(profile,\s*5\)/);
  assert.match(SOURCE, /TOP 5 SELF-TIME FRAMES/);
});

test('Prompt: one capture per run by default, --keep-running re-arms, SIGINT exits cleanly', () => {
  assert.match(SOURCE, /KEEP_RUNNING\s*=\s*process\.argv\.includes\('--keep-running'\)/);
  assert.match(SOURCE, /if \(!KEEP_RUNNING\) \{/);
  assert.match(SOURCE, /process\.on\('SIGINT'/);
  assert.match(SOURCE, /activeWs\?\.close\(\)/);
});

test('Prompt: does not modify any other source file (scripts/-only change surface)', () => {
  // The script must be self-contained: no relative imports reaching into src/.
  assert.doesNotMatch(SOURCE, /from ['"]\.\.\/src\//);
});
