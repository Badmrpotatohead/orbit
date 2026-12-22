// ============================================================================
// Orbit — pipeline acceptance stub agent
// ----------------------------------------------------------------------------
// A deterministic stand-in for a real coding agent, launched through the
// fail-closed release-gate runner override (src/release-gate-runner.js). It is
// deliberately derived from tests/fixtures/release-gate-stub-agent.mjs rather
// than importing it: that fixture is a single top-level script with no exported
// module shape, so reuse-by-import is not available.
//
// The existing release-gate stub is POLITE — one clean report chunk written to
// the wrapper's report-file handoff, then a prompt exit. A polite agent cannot
// reach the transport paths that wedge production. The hostile variants below
// exist to reach them: they emit the report into the live ConPTY stream, they
// corrupt it with ANSI repaints, they bury it under stream backpressure, and
// they refuse to exit afterwards so the exit-time re-scrape cannot rescue a
// report the live scanner dropped.
//
// IMPORTANT — no environment channel exists.
// buildReleaseGateRunnerEnv() hands the child a strict allowlist
// (comspec/path/pathext/systemroot/temp/tmp/tmpdir/windir/lang/lc_all/
// electron_run_as_node) plus ORBIT_CONFIG_DIR and ORBIT_RELEASE_GATE_RUN_ID.
// Every knob below therefore travels inside the prompt body, including the
// mandatory self-termination bound for the parking variants.
//
// Variants — polite (regression floor):
//   plain               commit one file, report SHIPPED with the real hash
//   no-commit           no commit at all, report PARTIAL / COMMIT: none
//   crash-no-report     exit 1 immediately: no report, no commit
//   needs-input         emit the idle NEEDS_INPUT sentinel and park
//   silent-hang         never report, never exit
//
// Variants — hostile (production wedge shapes):
//   report-then-park    commit + clean in-stream report, then never exit
//   ansi-repaint-report commit + report shredded by ANSI repaints, then park
//   flood-then-report   commit + backpressure flood + report, then park
//   corrupted-status-no-commit
//                       NO commit at all + an ANSI-shredded report that claims
//                       STATUS: Shipped / COMMIT: none, then park. This is the
//                       one shape where git truth cannot rescue a mis-latched
//                       status: there is no commit to infer from, so whatever
//                       the scanner latched off the corrupted stream is the
//                       only evidence the pipeline has.
//   commit-then-park-silently
//                       commit the work on the run branch, then park with NO
//                       report at all — the inverse of the above. Git truth is
//                       the ONLY evidence, and it lives on run/q<rowId> rather
//                       than on canonical.
//
// Variants — hostile (2026-08-19 q10754 live wedge, v3 suite):
//   echo-poison-then-report
//                       THE prompt-echo latch poisoning shape. Before doing any
//                       work at all the "TUI" echoes the injected prompt's own
//                       completion-report template, shredded exactly the way the
//                       live stream shredded it — STATUS reads "<Shipped," and
//                       COMMIT is a template placeholder rather than a hash. The
//                       stream latch accepts it (normalizeTerminalStatusCandidate
//                       strips the '<' and ',' and sees "shipped"), and because
//                       the latch is one-way the agent's REAL report — emitted
//                       after a real commit and repainted for the rest of the
//                       run — can never replace it.
//   park-no-report      commit real work, never emit a report, never exit, and
//                       keep emitting small spinner repaints forever. The
//                       repaints keep last_stream_activity fresh so the stalled-
//                       run sweep never fires and running-row liveness keeps
//                       voting the live child alive. The row is immortal.
//   no-run-branch       commit on the slot worktree's HEAD, then DETACH and
//                       delete refs/heads/run/q<rowId> so the run-branch ref the
//                       finalizer resolves does not exist, emit a clean report
//                       carrying the real commit, and exit promptly. Exit-time
//                       attribution verifies the commit; integration never runs.
//
// Env-var mode note: the header above is not decorative — buildReleaseGateRunner
// Env() hands the child a strict allowlist, so an ORBIT_PIPELINE_ACCEPTANCE_MODE
// variable would never reach this process. The v3 modes therefore travel through
// the same STUB_VARIANT prompt directive every existing mode uses. Every pre-
// existing variant below is byte-identical to its previous form.
// ============================================================================

import { execFileSync } from 'node:child_process';
import { existsSync, writeSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const cwd = process.cwd();
let prompt = process.argv[2] || '';
if (!prompt) for await (const chunk of process.stdin) prompt += chunk;

const directive = (name) => prompt
  .match(new RegExp(`^${name}:\\s*([^\\r\\n]+)`, 'mi'))?.[1]?.trim() || '';

const number = prompt.match(/#(\d+[a-z]?)/i)?.[1];
if (!number) throw new Error('pipeline-acceptance stub: prompt number missing');
const variant = directive('STUB_VARIANT') || 'plain';
const file = directive('STUB_FILE') || `runs/run-${number}.txt`;
const reportFile = directive('STUB_REPORT_FILE');
const questionBarrierFile = directive('STUB_QUESTION_BARRIER_FILE');

const PARK_VARIANTS = new Set([
  'report-then-park', 'ansi-repaint-report', 'flood-then-report', 'corrupted-status-no-commit',
  'commit-then-park-silently',
  // v3 (q10754) parking shapes.
  'echo-poison-then-report', 'park-no-report',
]);
const isParkVariant = PARK_VARIANTS.has(variant);

// Hard self-termination bound. Absent or unparseable falls back to a value that
// outlives Orbit's 3-minute post-marker idle teardown for the parking variants,
// so a wedge is observed rather than masked by the stub exiting first.
const hangMs = (() => {
  const raw = Number.parseInt(directive('STUB_HANG_MS'), 10);
  if (!Number.isFinite(raw)) return isParkVariant ? 480_000 : 120_000;
  return Math.min(900_000, Math.max(1_000, raw));
})();

// Flood budget for flood-then-report. The scan worker pool drops chunks once
// its queue passes 16MB (4MB under heap pressure) and never replays them
// (src/pty-stream-worker-pool.js:286-296), so the goal is to cross that ceiling
// faster than the pool can drain. Bounded in both bytes and wall time.
const floodBytesTarget = (() => {
  const raw = Number.parseInt(directive('STUB_FLOOD_BYTES'), 10);
  if (!Number.isFinite(raw)) return 24 * 1024 * 1024;
  return Math.min(256 * 1024 * 1024, Math.max(64 * 1024, raw));
})();
const floodMsBudget = (() => {
  const raw = Number.parseInt(directive('STUB_FLOOD_MS'), 10);
  if (!Number.isFinite(raw)) return 90_000;
  return Math.min(300_000, Math.max(1_000, raw));
})();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const git = (...args) => execFileSync(
  'git',
  args,
  { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
).trim();

// Concurrent runs share one .git common directory (each run worktree has its
// own index and branch, but ref/lock contention is repository-wide).
const gitRetry = (...args) => {
  for (let attempt = 0; ; attempt += 1) {
    try { return git(...args); } catch (error) {
      const detail = `${error?.stderr || ''}\n${error?.message || ''}`;
      if (attempt >= 40 || !/index\.lock|another git process|cannot lock ref|is at .* but expected/i.test(detail)) throw error;
      pause(Math.min(250, 25 * (attempt + 1)));
    }
  }
};

/**
 * Commit exactly one path. Repository hooks are deliberately NOT bypassed: the
 * run-scoped post-commit attribution recorder (src/run-commit-record.js) is
 * installed through core.hooksPath and must be allowed to fire.
 */
const commitFile = (relativePath, content, message) => {
  gitRetry('add', '--', relativePath);
  gitRetry('commit', '--only', '-m', message, '--', relativePath);
  return gitRetry('log', '-n', '1', '--format=%H', '--', relativePath);
};

/** Byte-exact synchronous ConPTY write. Never coalesced, never reordered. */
function writeStream(text) {
  const payload = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < payload.length) {
    const written = writeSync(process.stdout.fd, payload, offset, payload.length - offset);
    if (written <= 0) throw new Error('pipeline-acceptance stub: PTY accepted zero bytes');
    offset += written;
  }
}

function buildReport({ status, commit, summary, files, notes }) {
  return '<completion_report>\n'
    + `STATUS: ${status}\n`
    + `COMMIT: ${commit || 'none'}\n`
    + `SUMMARY: ${summary}\n`
    + `FILES: ${files}\n`
    + `NOTES: ${notes}\n`
    + '</completion_report>';
}

/**
 * Polite delivery: hand the report to the PTY wrapper's report-file channel
 * when the server bound one (src/server.js buildAgentPtyPowerShellCommand). The
 * wrapper emits it into the stream immediately before its exit banner, which is
 * the only ordering that is reliable on Windows for an immediately-exiting
 * child. Parking variants never use this path — they must ride the live stream.
 */
async function emitReportPolitely(fields) {
  const report = buildReport(fields);
  if (reportFile) {
    const temporary = `${reportFile}.${process.pid}.tmp`;
    await mkdir(path.dirname(reportFile), { recursive: true });
    await writeFile(temporary, `${report}\n`, 'utf8');
    await rename(temporary, reportFile);
    return;
  }
  writeStream(`${report}\n`);
}

async function drainAndExit(code) {
  await new Promise(resolve => process.stdout.write('', resolve));
  await new Promise(resolve => process.stderr.write('', resolve));
  await sleep(50);
  process.exit(code);
}

/**
 * Idle exactly like a real interactive TUI that has finished its task and is
 * waiting at its prompt: no further output at all, so Orbit's post-marker idle
 * teardown timer is free to run. Silence is the point — any keepalive byte
 * would reset that 3-minute timer and the reap could never happen.
 */
async function parkSilently(label) {
  process.stderr.write(`pipeline-acceptance stub: ${label} parked, self-terminating in ${hangMs}ms\n`);
  await sleep(hangMs);
  process.exit(0);
}

/**
 * Idle like a live TUI that is still ON SCREEN: a small spinner repaint every
 * `repaintMs`, forever. This is the opposite of parkSilently() and it is the
 * point of the v3 park shapes — every repaint refreshes last_stream_activity,
 * so the stalled-run sweep can never fire and running-row liveness keeps voting
 * the child alive. `extraChunk` lets a variant re-paint its completion report
 * alongside the spinner, which is what the q10754 agent did for ~40 minutes.
 */
async function parkWithRepaints(label, { repaintMs = 15_000, extraChunk = null, extraEvery = 4 } = {}) {
  process.stderr.write(
    `pipeline-acceptance stub: ${label} parked WITH repaints every ${repaintMs}ms, `
    + `self-terminating in ${hangMs}ms\n`,
  );
  const deadline = Date.now() + hangMs;
  const frames = ['|', '/', '-', '\\'];
  for (let tick = 0; Date.now() < deadline; tick += 1) {
    writeStream(`\r\x1b[K${frames[tick % frames.length]} working ${tick}`);
    if (extraChunk && tick > 0 && tick % extraEvery === 0) writeStream(`\r\n${extraChunk}\r\n> `);
    await sleep(repaintMs);
  }
  process.exit(0);
}

const repaintMs = (() => {
  const raw = Number.parseInt(directive('STUB_REPAINT_MS'), 10);
  if (!Number.isFinite(raw)) return 15_000;
  return Math.min(120_000, Math.max(1_000, raw));
})();

function commitImplementation() {
  const target = path.join(cwd, ...file.split('/'));
  return mkdir(path.dirname(target), { recursive: true })
    .then(() => {
      const implementation = `pipeline acceptance ${number} — ${variant}\n`;
      return writeFile(target, implementation).then(() => implementation);
    })
    .then((implementation) => {
      const commit = commitFile(file, implementation, `[Fixture] Prompt #${number} pipeline acceptance`);
      if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
        throw new Error(`pipeline-acceptance stub: unusable commit hash '${commit}'`);
      }
      return commit;
    });
}

// ── crash-no-report ─────────────────────────────────────────────────────────
if (variant === 'crash-no-report') {
  process.stderr.write('pipeline-acceptance stub: synthetic hard failure with no completion report\n');
  await new Promise(resolve => process.stderr.write('', resolve));
  process.exit(1);
}

// ── silent-hang ─────────────────────────────────────────────────────────────
if (variant === 'silent-hang') {
  await parkSilently('silent-hang (no report at all)');
}

// ── needs-input ─────────────────────────────────────────────────────────────
if (variant === 'needs-input') {
  writeStream('{"orbit":"needs_input","question":"Which acceptance colour should I use?"}\n');
  const deadline = Date.now() + hangMs;
  while (Date.now() < deadline) {
    if (questionBarrierFile && existsSync(questionBarrierFile)) break;
    await sleep(100);
  }
  process.exit(0);
}

// ── no-commit ───────────────────────────────────────────────────────────────
if (variant === 'no-commit') {
  await emitReportPolitely({
    status: 'Partial',
    commit: '',
    summary: `pipeline acceptance ${variant}: implementation deliberately not committed`,
    files: 'none',
    notes: `variant ${variant}`,
  });
  await drainAndExit(0);
}

// ── commit-then-park-silently ───────────────────────────────────────────────
// THE 8/19 dead-run shape (blc q10748/q10749). The agent does the work and
// commits it on its own run branch, then goes silent WITHOUT ever emitting a
// completion report — in production the agent died, or Orbit was closed, before
// any report could be scanned. The row is therefore left carrying NO report
// evidence whatsoever: no report_seen_at, no reported_commit_hash, no verified
// hash. The only proof the run shipped anything is the commit sitting on
// run/q<rowId>, which is exactly the evidence boot recovery never looked at.
if (variant === 'commit-then-park-silently') {
  await commitImplementation();
  await parkSilently(variant);
}

// ── report-then-park ────────────────────────────────────────────────────────
// THE production wedge shape. A real interactive TUI prints its completion
// report into the live stream and then returns to its prompt; it does not exit.
// Orbit is supposed to notice the marker and tear the PTY down itself. The
// report-file handoff is deliberately not used: the wrapper only flushes that
// file after the child exits, and this child never does.
if (variant === 'report-then-park') {
  const commit = await commitImplementation();
  writeStream(`${buildReport({
    status: 'Shipped',
    commit,
    summary: `pipeline acceptance ${variant} committed ${file}`,
    files: file,
    notes: `variant ${variant}`,
  })}\n`);
  await sleep(500);
  // A settled interactive prompt, then silence.
  writeStream('\r\n> ');
  await parkSilently(variant);
}

// ── ansi-repaint-report ─────────────────────────────────────────────────────
// The report is real and complete in logical order, but it arrives the way a
// repainting TUI actually emits it: many small writes, full-screen repaints,
// erase-line and cursor-forward sequences landing MID-WORD inside the STATUS
// value. These are the exact production corruption signatures ("Shipped\x1b[1C",
// "Shipped\x1b[K", "<Shipped,", "Shippd"). Any scanner that strips ANSI before
// matching recovers it; a scanner that matches raw bytes does not.
if (variant === 'ansi-repaint-report') {
  const commit = await commitImplementation();
  const repaint = '\x1b[2J\x1b[H';
  const eraseLine = '\x1b[K';
  const forward = '\x1b[1C';

  const chunks = [
    repaint,
    'thinking',
    `${eraseLine}\r`,
    'assembling completion report',
    `${eraseLine}\r`,
    repaint,
    '<completion',           // tag split
    '_report>\r\n',
    'STAT',                  // label split
    `US: Ship${eraseLine}`,  // mid-word erase-line  -> "Ship\x1b[K"
    'p',
    `${forward}`,            // mid-word cursor-forward -> "Shipp\x1b[1C"
    'ed\r\n',
    'COMM',
    `IT: ${commit.slice(0, 12)}`,
    `${commit.slice(12)}\r\n`,
    `SUMMARY: pipeline acceptance ${variant}`,
    ` shredded by ANSI repaints\r\n`,
    `FILES: ${file}\r\n`,
    'NOTES: variant ',
    `${variant}${eraseLine}\r\n`,
    '</completion',
    '_report>\r\n',
    repaint,
    '> ',
  ];
  for (const chunk of chunks) {
    writeStream(chunk);
    // Force separate ConPTY writes so the splits survive as real chunk
    // boundaries rather than being merged inside one buffer.
    await sleep(35);
  }
  await parkSilently(variant);
}

// ── flood-then-report ───────────────────────────────────────────────────────
// Push past the scan worker pool's backlog ceiling, then emit the report while
// ingest is (or has just been) paused. Dropped chunks are never replayed, so a
// report emitted inside that window is silently lost. Parking afterwards denies
// the exit-time re-scrape any chance to rescue it.
if (variant === 'flood-then-report') {
  const commit = await commitImplementation();
  const line = `${'flood'.repeat(200)}\r\n`;               // ~1KB
  const block = Buffer.from(line.repeat(64), 'utf8');      // ~64KB per write
  const startedAt = Date.now();
  let flooded = 0;
  const report = buildReport({
    status: 'Shipped',
    commit,
    summary: `pipeline acceptance ${variant} committed ${file}`,
    files: file,
    notes: `variant ${variant}`,
  });
  let reportEmitted = false;
  // Emit the report roughly two thirds of the way through the flood, i.e.
  // after the ceiling should already have been breached but while junk is
  // still arriving behind it.
  const reportAtBytes = Math.floor(floodBytesTarget * 0.66);
  while (flooded < floodBytesTarget && Date.now() - startedAt < floodMsBudget) {
    let offset = 0;
    while (offset < block.length) {
      const written = writeSync(process.stdout.fd, block, offset, block.length - offset);
      if (written <= 0) break;
      offset += written;
    }
    flooded += offset;
    if (!reportEmitted && flooded >= reportAtBytes) {
      writeStream(`\r\n${report}\r\n`);
      reportEmitted = true;
    }
  }
  if (!reportEmitted) writeStream(`\r\n${report}\r\n`);
  // Keep junk flowing immediately after the report so it cannot be the tail.
  for (let index = 0; index < 64; index += 1) writeStream(line);
  const elapsedMs = Date.now() - startedAt;
  // Telemetry has to leave the PTY by a side channel: anything written to the
  // stream is exactly what the test cannot trust here. ORBIT_CONFIG_DIR is one
  // of the few variables the runner allowlist forwards, so the test can read it.
  const configDir = String(process.env.ORBIT_CONFIG_DIR || '').trim();
  if (configDir) {
    await writeFile(
      path.join(configDir, 'pipeline-acceptance-flood.json'),
      `${JSON.stringify({
        bytesFlooded: flooded,
        elapsedMs,
        bytesTarget: floodBytesTarget,
        msBudget: floodMsBudget,
        reportEmittedAtBytes: reportAtBytes,
        reachedTarget: flooded >= floodBytesTarget,
      })}\n`,
      'utf8',
    );
  }
  process.stderr.write(
    `pipeline-acceptance stub: flooded ${flooded} bytes in ${elapsedMs}ms `
    + `(target ${floodBytesTarget}, budget ${floodMsBudget}ms)\n`,
  );
  await parkSilently(variant);
}

// ── corrupted-status-no-commit ──────────────────────────────────────────────
// The one case where git truth cannot rescue a wrong latched status.
//
// ansi-repaint-report proves that a shredded STATUS still settles correctly,
// because a real commit exists and legacy git-truth inference overrides whatever
// the scanner latched. Remove the commit and that safety net is gone: the row's
// only evidence is the value the scanner pulled out of a stream that split
// "Shipped" mid-word around \x1b[K and \x1b[1C. If the scanner latches "Shipp"
// (or worse, "Shipped") the pipeline is being handed a success claim for a run
// that produced nothing at all, and it must still refuse to settle as success.
if (variant === 'corrupted-status-no-commit') {
  const repaint = '\x1b[2J\x1b[H';
  const eraseLine = '\x1b[K';
  const forward = '\x1b[1C';

  // Byte-for-byte the ansi-repaint-report splits, with COMMIT: none and no
  // git operation of any kind anywhere in this branch.
  const chunks = [
    repaint,
    'thinking',
    `${eraseLine}\r`,
    'assembling completion report',
    `${eraseLine}\r`,
    repaint,
    '<completion',           // tag split
    '_report>\r\n',
    'STAT',                  // label split
    `US: Ship${eraseLine}`,  // mid-word erase-line     -> "Ship\x1b[K"
    'p',
    `${forward}`,            // mid-word cursor-forward -> "Shipp\x1b[1C"
    'ed\r\n',
    'COMM',
    'IT: no',
    'ne\r\n',
    `SUMMARY: pipeline acceptance ${variant}`,
    ' claims success while committing nothing\r\n',
    'FILES: none\r\n',
    'NOTES: variant ',
    `${variant}${eraseLine}\r\n`,
    '</completion',
    '_report>\r\n',
    repaint,
    '> ',
  ];
  for (const chunk of chunks) {
    writeStream(chunk);
    await sleep(35);
  }
  await parkSilently(variant);
}

// ── echo-poison-then-report ─────────────────────────────────────────────────
// DEFECT 1 (q10754, 2026-08-19). The injected prompt carries the completion
// report TEMPLATE. A TUI agent echoes its prompt back onto the screen before it
// starts working, so the template arrives in the stream seconds after spawn —
// shredded, because it is being rendered, not printed. The live shred produced
//
//   [agent-pty] antigravity: completion_report latched mid-stream —
//     source=stream-latch, status="<Shipped,", commit=missing ...
//
// four seconds after spawn, BEFORE the agent had produced a single line of real
// output. `<Shipped,` survives normalizeTerminalStatusCandidate (the leading '<'
// and trailing ',' are edge noise, leaving the lone token "shipped"), so the
// latch treats the echo as a terminal report and closes. The latch is one-way:
// `push()` returns early forever once `latched` is set. The agent then does the
// real work, commits, prints a clean STATUS: Shipped / COMMIT: <40 hex> report
// and repaints it for the rest of the session — and none of it is ever seen.
// report_seen_at stayed NULL for 40 minutes.
if (variant === 'echo-poison-then-report') {
  // (1) The poisoned echo, FIRST, before any work. Split across chunks the way a
  //     repainting TUI actually emits it.
  const eraseLine = '\x1b[K';
  const poison = [
    '\x1b[2J\x1b[H',
    'Reading prompt...\r\n',
    '<completion',
    '_report>\r\n',
    'STAT',
    `US: <Shipped,${eraseLine}\r\n`,   // the exact live shred signature
    'COMM',
    'IT: [full hash]\r\n',
    'SUMMARY: [one line]\r\n',
    'FILES: [list]\r\n',
    'NOTES: [anything]\r\n',
    '</completion',
    '_report>\r\n',
  ];
  for (const chunk of poison) {
    writeStream(chunk);
    await sleep(35);
  }
  // (2) Only now does the agent begin. The live gap was ~4s of echo followed by
  //     minutes of real work; a short pause is enough to prove ordering.
  await sleep(1500);
  writeStream('\r\nnow actually working on the task\r\n');
  const commit = await commitImplementation();

  // (3) The REAL report: clean STATUS, full commit hash, well-formed block.
  const real = buildReport({
    status: 'Shipped',
    commit,
    summary: `pipeline acceptance ${variant} committed ${file}`,
    files: file,
    notes: `variant ${variant}`,
  });
  writeStream(`\r\n${real}\r\n`);
  await sleep(500);
  writeStream('\r\n> ');
  // (4) Park like the live TUI did, repainting the real report over and over.
  //     18 copies of the hash reached the raw PTY stream in production and not
  //     one of them was re-latched.
  await parkWithRepaints(variant, { repaintMs, extraChunk: real, extraEvery: 3 });
}

// ── park-no-report ──────────────────────────────────────────────────────────
// DEFECT 2 (q10754, 2026-08-19). The agent commits real work, never emits a
// completion report, never exits, and keeps repainting. Two safety nets are
// disarmed at once by that last clause: the stalled-run sweep reads
// last_stream_activity (kept fresh by every repaint) and running-row liveness
// votes on the live child (still there). Meanwhile the ONLY reason that can fire
// the completion signal is 'pty-completion-report' (src/server.js:27927-27928),
// and there is no report. The row is immortal — `running` forever, with its work
// already committed and provable from git.
if (variant === 'park-no-report') {
  writeStream('\x1b[2J\x1b[Hstarting task\r\n');
  await commitImplementation();
  writeStream('\r\ncommitted; returning to prompt\r\n> ');
  await parkWithRepaints(variant, { repaintMs });
}

// ── no-run-branch ───────────────────────────────────────────────────────────
// DEFECT 3 (q10754, 2026-08-19). At kill time the exit re-scrape read the report
// correctly and process-exit attribution VERIFIED the commit — verdict_evidence
// source=git_commit, verified:true, accepted:true. But refs/heads/run/q10754 did
// not exist, because the agent had committed on the slot worktree's HEAD rather
// than on the run branch Orbit expected. The git executor logged
//
//   REJECTION git rev-parse --verify --quiet refs/heads/run/q10754^{commit}
//     ... caller=repository-snapshot code=1
//
// integration never ran, the verdict fell through to FAILED with the headline
// "Attributed commit ... at process exit", and the publication queue looped
// state=WORK_NOT_COMMITTED reason=no-upstream.
//
// The harness DOES check the run branch out in the slot worktree, so the
// reachable equivalent is to commit, detach HEAD onto that commit (which keeps
// the work alive and reachable from the worktree exactly as in the specimen),
// and then delete the now-unoccupied run branch ref. The observable end state is
// identical: a verified commit exists, refs/heads/run/q<rowId> does not.
if (variant === 'no-run-branch') {
  const branchBefore = (() => {
    try { return gitRetry('rev-parse', '--abbrev-ref', 'HEAD'); } catch { return ''; }
  })();
  const commit = await commitImplementation();

  let branchRemoved = 'not-attempted';
  if (/^run\/q\d+$/.test(branchBefore)) {
    try {
      // Detach first: git refuses to delete a branch checked out in a worktree.
      gitRetry('checkout', '--detach', commit);
      gitRetry('branch', '-D', branchBefore);
      branchRemoved = `deleted ${branchBefore}`;
    } catch (error) {
      branchRemoved = `failed: ${error?.stderr || error?.message || error}`;
    }
  } else {
    branchRemoved = `HEAD was '${branchBefore}', not a run branch`;
  }
  // Side channel: the PTY stream is exactly what this scenario cannot trust.
  const configDir = String(process.env.ORBIT_CONFIG_DIR || '').trim();
  if (configDir) {
    await writeFile(
      path.join(configDir, `pipeline-acceptance-no-run-branch-${number}.json`),
      `${JSON.stringify({ number, branchBefore, commit, branchRemoved })}\n`,
      'utf8',
    );
  }
  process.stderr.write(`pipeline-acceptance stub: no-run-branch — ${branchRemoved}\n`);

  // A clean, well-formed report carrying the REAL commit, then a prompt exit.
  writeStream(`${buildReport({
    status: 'Shipped',
    commit,
    summary: `pipeline acceptance ${variant} committed ${file} with no run branch ref`,
    files: file,
    notes: `variant ${variant}; ${branchRemoved}`,
  })}\n`);
  await drainAndExit(0);
}

// ── plain (default) ─────────────────────────────────────────────────────────
if (variant !== 'plain') {
  throw new Error(`pipeline-acceptance stub: unknown STUB_VARIANT '${variant}'`);
}

const commit = await commitImplementation();
await emitReportPolitely({
  status: 'Shipped',
  commit,
  summary: `pipeline acceptance ${variant} committed ${file}`,
  files: file,
  notes: `variant ${variant}`,
});
await drainAndExit(0);
