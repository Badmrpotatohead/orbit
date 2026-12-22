// ============================================================================
// Orbit — pipeline acceptance harness (shared machinery)
// ----------------------------------------------------------------------------
// Everything the acceptance suites need to drive a real, isolated Orbit server
// over its public HTTP surface: scratch git repositories, an Electron-as-node
// server child with its own ORBIT_CONFIG_DIR, the durable-state readers, the
// eleven-point settlement contract, and the wedge forensics used to tell a
// harness bug apart from a reproduced production defect.
//
// Consumed by:
//   tests/pipeline-acceptance.test.mjs      (v1 — Scenarios A–F)
//   tests/pipeline-acceptance-v2.test.mjs   (v2 — hostile settlement shapes)
//
// The production-queue guard used to make all of this impossible: its preload
// recomputed ORBIT_TEST_PRODUCTION_QUEUE_DB from the CHILD's own config dir, so
// a sandboxed server's scratch queue.db was mislabelled "production" and
// src/db-driver.js refused to open it (server exit 7). That is fixed in
// tests/helpers/production-queue-guard.mjs, which now pins the operator's real
// queue once and lets every descendant inherit the pin. This harness therefore
// passes the inherited NODE_OPTIONS through untouched and simply re-states the
// pin explicitly, so the guard stays armed against the real user queue.
// ============================================================================

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

const execFileAsync = promisify(execFile);
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const fixtureDir = path.join(root, 'tests', 'fixtures');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const PROJECT = 'pipeline_acceptance';

// src/queue.js:597 — the authoritative terminal set.
export const QUEUE_TERMINAL_STATUSES = new Set([
  'completed', 'partial', 'failed', 'evidence_incomplete', 'evidence_conflict',
  'failed_setup', 'launch_failed', 'guard_dead', 'cancelled', 'superseded',
  'replaced', 'cleared_error', 'needs_input', 'stuck', 'timeout',
  'failed_to_cancel', 'detachment_failed', 'orphaned', 'canceled-by-parent',
]);
// needs_input is "terminal" for the queue runner but is an operator-waiting
// parking state, not a settlement. Settlement assertions use the narrower set.
export const SETTLED_STATUSES = new Set(
  [...QUEUE_TERMINAL_STATUSES].filter(status => status !== 'needs_input'),
);

// Statuses/verdicts that assert "this run succeeded". Nothing that failed to
// produce a commit may ever land in these sets.
export const SUCCESS_STATUSES = new Set(['completed']);
export const SUCCESS_VERDICTS = new Set(['shipped', 'integrated_not_published']);

// ── environment hygiene ─────────────────────────────────────────────────────

/**
 * Base environment for git and for the server child. Mirrors the golden gate's
 * practice: strip inherited git plumbing that would redirect index/config, and
 * neutralize the memtrace pre-commit hook.
 */
export function baseEnv() {
  const env = { ...process.env, MEMTRACE_PRECOMMIT: 'off' };
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
}

export const run = (command, args, cwd) => execFileAsync(command, args, {
  cwd,
  env: baseEnv(),
  windowsHide: true,
  maxBuffer: 8 * 1024 * 1024,
});

export async function git(cwd, ...args) {
  return (await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd)).stdout.trim();
}

export async function gitOk(cwd, ...args) {
  try { await git(cwd, ...args); return true; } catch { return false; }
}

// ── scratch repository ──────────────────────────────────────────────────────

export async function makeRepo(base, name) {
  const work = path.join(base, name);
  const origin = path.join(base, `${name}-origin.git`);
  await mkdir(work, { recursive: true });
  await git(base, 'init', '--bare', origin);
  await git(work, 'init');
  await git(work, 'config', 'user.email', 'pipeline-acceptance@example.invalid');
  await git(work, 'config', 'user.name', 'Orbit Pipeline Acceptance');
  await writeFile(path.join(work, 'README.md'), 'pipeline acceptance\n');
  await writeFile(path.join(work, '.gitignore'), '.orbit/\n.worktrees/\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.md'), '# Completion Log — Pipeline Acceptance\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Pipeline Acceptance\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '-m', 'acceptance baseline');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-u', 'origin', 'HEAD');
  return {
    work,
    origin,
    baseline: await git(work, 'rev-parse', 'HEAD'),
    branch: await git(work, 'rev-parse', '--abbrev-ref', 'HEAD'),
  };
}

// ── HTTP surface ────────────────────────────────────────────────────────────

export async function request(baseUrl, route, { method = 'GET', body, expectOk = true } = {}) {
  const retryable = ['GET', 'HEAD'].includes(method);
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      break;
    } catch (error) {
      if (!retryable || attempt >= 8) throw error;
      await sleep(250);
    }
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  if (expectOk) {
    assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  }
  return payload;
}

export const rowById = (baseUrl, id) => request(baseUrl, `/api/queue/item/${id}`);

export async function waitFor(predicate, { timeoutMs, description, logs = () => '' }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(250);
  }
  assert.fail(
    `${description} timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}\n${logs().slice(-12000)}`,
  );
}

export function parsedObject(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '{}')); } catch { return {}; }
}

// ── prompt construction ─────────────────────────────────────────────────────

let promptSequence = 0;

export async function enqueue(baseUrl, {
  variant,
  file = null,
  expectedOutcome = 'commit',
  hangMs = null,
  questionBarrierFile = null,
  floodBytes = null,
  floodMs = null,
}) {
  promptSequence += 1;
  const stubFile = file || `acceptance-${variant}-${promptSequence}.txt`;
  const lines = [
    `[Orbit] Prompt #${promptSequence} — pipeline acceptance ${variant}`,
    'complexity: low',
    `expected_outcome: ${expectedOutcome}`,
    `STUB_VARIANT: ${variant}`,
    `STUB_FILE: ${stubFile}`,
    // Rebound by the server to the real PTY report-handoff path when the
    // release-gate runner is active (src/spawn/spawn-claude-code.js:5786).
    'STUB_REPORT_FILE: pending',
  ];
  if (hangMs != null) lines.push(`STUB_HANG_MS: ${hangMs}`);
  if (floodBytes != null) lines.push(`STUB_FLOOD_BYTES: ${floodBytes}`);
  if (floodMs != null) lines.push(`STUB_FLOOD_MS: ${floodMs}`);
  if (questionBarrierFile) lines.push(`STUB_QUESTION_BARRIER_FILE: ${questionBarrierFile}`);
  lines.push('');

  const response = await request(baseUrl, `/prompt/${PROJECT}`, {
    method: 'POST',
    body: {
      content: lines.join('\n'),
      complexity: 'low',
      expected_outcome: expectedOutcome,
      outcome_paths: expectedOutcome === 'commit' ? [stubFile] : [],
      model: 'claude-sonnet-4-6',
      source: 'pipeline-acceptance',
    },
  });
  const id = Number(response.id || response.queueId || response.promptId);
  assert.equal(
    Number.isSafeInteger(id) && id > 0,
    true,
    `enqueue(${variant}) did not return a row id: ${JSON.stringify(response)}`,
  );
  return { id, variant, stubFile, expectedOutcome };
}

export const approve = (baseUrl, id) => request(baseUrl, `/queue/${PROJECT}/${id}/approve`, { method: 'POST' });

// ── durable-state readers ───────────────────────────────────────────────────

export function openQueueDb(configDir) {
  return new Database(path.join(configDir, 'queue.db'), { readonly: true, fileMustExist: true });
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function durableSnapshot(configDir, rowId) {
  const db = openQueueDb(configDir);
  try {
    return {
      row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId) || null,
      verdictHistory: db
        .prepare('SELECT * FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id ASC')
        .all(rowId),
      runCommits: tableExists(db, 'prompt_run_commits')
        ? db.prepare('SELECT * FROM prompt_run_commits WHERE queue_row_id = ? ORDER BY commit_sequence ASC').all(rowId)
        : [],
      integrityFlags: tableExists(db, 'integrity_flags')
        ? db.prepare('SELECT * FROM integrity_flags WHERE queue_row_id = ? AND resolved_at IS NULL').all(rowId)
        : [],
      poolRows: tableExists(db, 'worktree_dependency_pool')
        ? db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ?').all(rowId)
        : [],
      historyRows: tableExists(db, 'prompt_history')
        ? db.prepare('SELECT * FROM prompt_history WHERE queue_row_id = ?').all(rowId)
        : [],
    };
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

/** Every dependency-pool row, regardless of owner. Used for residue checks. */
export function poolResidue(configDir) {
  const db = openQueueDb(configDir);
  try {
    if (!tableExists(db, 'worktree_dependency_pool')) return [];
    return db
      .prepare('SELECT slot_id, state, owner_queue_row_id FROM worktree_dependency_pool ORDER BY slot_id')
      .all();
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

/**
 * #7240 deleted the durable publication queue: there are no per-commit entries
 * under `<git-common-dir>/orbit-publication/` any more, only the repository
 * turn lock. This reader is kept so a repository carrying RESIDUE from a
 * pre-#7240 build still fails assertion [8] instead of silently passing; on a
 * current build it always returns an empty list.
 */
export async function publicationEntries(repoRoot, rowId = null) {
  const directory = path.join(repoRoot, '.git', 'orbit-publication');
  let names = [];
  try { names = await readdir(directory); } catch { return []; }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    if (rowId != null && !name.startsWith(`q${rowId}-`)) continue;
    let parsed = null;
    try { parsed = JSON.parse(await readFile(path.join(directory, name), 'utf8')); } catch { parsed = null; }
    entries.push({ name, state: String(parsed?.state || '').trim().toLowerCase() });
  }
  return entries;
}

export async function unsettledPublicationEntries(repoRoot, rowId) {
  return (await publicationEntries(repoRoot, rowId))
    .filter(entry => ['queued', 'publishing', 'retry_pending'].includes(entry.state));
}

/** Directory names left under .worktrees, i.e. run worktrees never cleaned up. */
export async function worktreeResidue(repoRoot) {
  try {
    return (await readdir(path.join(repoRoot, '.worktrees'), { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch { return []; }
}

// ── the eleven-point settlement contract ────────────────────────────────────

/**
 * How long assertion [9] waits for asynchronous push confirmation before it
 * calls a row stranded. Sized to cover one full periodic ancestry recheck plus
 * its git round trips, with headroom for a loaded machine.
 */
export const PUSH_CONFIRMATION_TIMEOUT_MS = 90_000;

/**
 * @param {'success'|'partial'|'failed'|'cancelled'} expectation
 */
export async function assertSettledRow({
  configDir, repo, rowId, variant, expectation, expectedFile = null, logs = () => '',
}) {
  const advisory = [];
  const snapshot = durableSnapshot(configDir, rowId);
  const { row } = snapshot;
  const context = () => `q${rowId} (${variant}) row=${JSON.stringify(row)}\n`
    + `verdictHistory=${JSON.stringify(snapshot.verdictHistory)}\n`
    + `runCommits=${JSON.stringify(snapshot.runCommits)}\n`
    + `poolRows=${JSON.stringify(snapshot.poolRows)}\n`
    + `integrityFlags=${JSON.stringify(snapshot.integrityFlags)}`;

  assert.ok(row, `q${rowId} has no prompts row`);
  const status = String(row.status || '').trim().toLowerCase();
  const verdict = String(row.verdict || '').trim().toLowerCase() || null;

  // (1) terminal status
  assert.equal(
    QUEUE_TERMINAL_STATUSES.has(status), true,
    `[1] q${rowId} status '${status}' is not terminal\n${context()}`,
  );

  // (2) verdict correct for the variant — read the verdict column, never
  //     report_status, which is only the agent's own claim.
  const expectedVerdicts = {
    success: new Set(['shipped', 'integrated_not_published']),
    partial: new Set(['partial', 'evidence_incomplete', 'failed']),
    failed: new Set(['failed', 'evidence_incomplete']),
    cancelled: new Set(['cancelled', 'superseded']),
  }[expectation];
  assert.ok(expectedVerdicts, `unknown expectation '${expectation}'`);
  assert.equal(
    expectedVerdicts.has(String(verdict)), true,
    `[2] q${rowId} verdict '${verdict}' not in {${[...expectedVerdicts].join(', ')}} for ${expectation}\n${context()}`,
  );
  if (expectation !== 'success') {
    assert.notEqual(
      status, 'completed',
      `[2] q${rowId} settled 'completed' for a non-success variant\n${context()}`,
    );
  }

  if (expectation === 'success') {
    // (3) the integration object is real, the canonical branch actually
    //     contains it, and the verified implementation commit's work is inside
    //     it.
    //
    //     This used to be `commit_verified_hash === integrated_commit_hash`,
    //     which only ever described one integration shape: a fast-forward
    //     preserves the run commit's identity, while a non-fast-forward landing
    //     records a distinct integration object. The dead-owner
    //     run-branch reconciler lands with `--no-ff`, so its integration object
    //     is a MERGE commit while commit_verified_hash deliberately stays the
    //     implementation commit: a recovery is explicitly "never authority to
    //     rewrite the row's recorded provenance"
    //     (src/run-branch-reconciler.js:515-518), and
    //     tests/settlement-reconciliation-6205.test.mjs pins that preservation.
    //     Equality is therefore one legal shape, not the contract.
    //
    //     The contract that holds in EVERY landing shape — and the only one
    //     worth asserting — is delivery: canonical contains the integration
    //     object, and the integration object contains the implementation work,
    //     either as the same commit, as an ancestor, or (ce1d22aa7) as a stable
    //     patch twin, because recoveries land under new hashes by design.
    const integrated = String(row.integrated_commit_hash || '').trim();
    assert.match(
      integrated, /^[0-9a-f]{40,64}$/i,
      `[3] q${rowId} integrated_commit_hash is not a hash: '${integrated}'\n${context()}`,
    );
    assert.equal(
      await gitOk(repo.work, 'cat-file', '-e', `${integrated}^{commit}`), true,
      `[3] q${rowId} integrated_commit_hash ${integrated} does not exist in the scratch repo\n${context()}`,
    );
    assert.equal(
      await gitOk(repo.work, 'merge-base', '--is-ancestor', integrated, repo.branch), true,
      `[3] q${rowId} integrated_commit_hash ${integrated} is not contained by ${repo.branch} — `
      + `integration was recorded but never landed\n${await git(repo.work, 'log', '--oneline', '-8')}\n${context()}`,
    );
    const verified = String(row.commit_verified_hash || '').trim();
    assert.match(
      verified, /^[0-9a-f]{40,64}$/i,
      `[3] q${rowId} commit_verified_hash is not a hash: '${verified}'\n${context()}`,
    );
    assert.equal(
      await gitOk(repo.work, 'cat-file', '-e', `${verified}^{commit}`), true,
      `[3] q${rowId} commit_verified_hash ${verified} does not exist in the scratch repo\n${context()}`,
    );
    if (verified.toLowerCase() !== integrated.toLowerCase()) {
      const containedByAncestry = await gitOk(
        repo.work, 'merge-base', '--is-ancestor', verified, integrated,
      );
      // `git cherry <upstream> <head>` compares STABLE PATCH IDS: a '-' line
      // means that patch is already applied upstream under a different hash.
      const cherry = containedByAncestry
        ? ''
        : await git(repo.work, 'cherry', integrated, verified).catch(() => '');
      const patchTwin = cherry
        .split(/\r?\n/)
        .some(line => line.trim().toLowerCase() === `- ${verified.toLowerCase()}`);
      assert.equal(
        containedByAncestry || patchTwin, true,
        `[3] q${rowId} commit_verified_hash '${verified}' is neither the integration object `
        + `'${integrated}' nor contained by it (no ancestry, no stable patch twin) — the `
        + `implementation work is absent from what actually landed\n`
        + `integration_method=${row.integration_method}\ngit cherry ${integrated} ${verified}:\n${cherry}\n`
        + `${await git(repo.work, 'log', '--oneline', '--graph', '-8')}\n${context()}`,
      );
    }

    // (4) commit-time attribution receipt.
    //
    // The pipeline arming step IS assertable and is asserted hard. The receipt
    // itself is not reachable under the release-gate runner: the run-scoped
    // post-commit recorder is delivered to the agent as GIT_CONFIG_KEY_n /
    // GIT_CONFIG_VALUE_n (src/run-commit-record.js:270 via
    // appendGitConfigEnvironment), and src/spawn/spawn-claude-code.js:5673
    // replaces the whole child environment with buildReleaseGateRunnerEnv()
    // for a synthetic agent — an allowlist that has no GIT_CONFIG_* entries
    // (src/release-gate-runner.js:15-27). Commit attribution therefore falls
    // back to legacy run-window inference in every gate run, so a missing
    // receipt is reported as advisory rather than red.
    const metadata = parsedObject(row.metadata);
    assert.equal(
      metadata?.commitAttributionRecord?.expected, true,
      `[4] q${rowId} never armed the post-commit attribution recorder\n${context()}`,
    );
    if (snapshot.runCommits.length === 0) {
      advisory.push(
        `[4] q${rowId} has no prompt_run_commits row (release-gate runner env allowlist drops `
        + 'GIT_CONFIG_* so the post-commit recorder hook never reaches the agent child)',
      );
    }
  }

  // (5) terminal verdict event recorded and consistent with the row
  const terminalEvents = snapshot.verdictHistory.filter(
    event => String(event.event_type) === 'terminal_verdict',
  );
  assert.equal(
    terminalEvents.length >= 1, true,
    `[5] q${rowId} has no terminal_verdict event in prompt_verdict_history\n${context()}`,
  );
  const lastTerminal = terminalEvents[terminalEvents.length - 1];
  assert.equal(
    String(lastTerminal.new_verdict || '').trim().toLowerCase(), String(verdict),
    `[5] q${rowId} last terminal_verdict '${lastTerminal.new_verdict}' != row verdict '${verdict}'\n${context()}`,
  );

  // (6) any archived copy carries a terminal status
  for (const archived of snapshot.historyRows) {
    assert.equal(
      QUEUE_TERMINAL_STATUSES.has(String(archived.status || '').trim().toLowerCase()), true,
      `[6] q${rowId} archived row has non-terminal status '${archived.status}'\n${context()}`,
    );
  }

  // (7) the worktree dependency-pool slot was released
  assert.deepEqual(
    snapshot.poolRows.map(entry => ({ slot: entry.slot_id, state: entry.state })), [],
    `[7] q${rowId} still owns worktree_dependency_pool slot(s)\n${context()}`,
  );

  // (8) no publication-queue entry left mid-flight
  const unsettled = await unsettledPublicationEntries(repo.work, rowId);
  assert.deepEqual(
    unsettled, [],
    `[8] q${rowId} has unsettled publication entries\n${context()}`,
  );

  // (9) integrated-awaiting-push must carry a push confirmation.
  //
  // BOUNDED WAIT, not a snapshot. #7240 removed the durable queue and its
  // drain: a project whose policy requires Orbit to push now gets ONE direct
  // attempt inside the settlement path, and everything else is the agent's own
  // push, which settlement OBSERVES. Publication confirmation can therefore
  // still land after the row is terminal — either from that direct attempt or
  // from the ONE periodic ancestry recheck
  // (`reconcileCommittedLocalUnpushedRows` in src/server.js), which writes
  // `push_confirmed_at` when it proves the commit is on the canonical remote.
  // A snapshot read therefore races a perfectly healthy pipeline — which is how
  // this assertion fired once against v1 Scenario A on a loaded machine and was
  // clean on an idle rerun. Only a row STILL awaiting push after the bound is
  // the defect; the wait can delay a failure but can never mask one.
  let pushRow = row;
  const awaitingPush = candidate => String(candidate?.integration_push_state || '').trim().toLowerCase()
    === 'integrated-awaiting-push';
  if (awaitingPush(pushRow) && !pushRow.push_confirmed_at) {
    const deadline = Date.now() + PUSH_CONFIRMATION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(500);
      pushRow = durableSnapshot(configDir, rowId).row || pushRow;
      if (!awaitingPush(pushRow) || pushRow.push_confirmed_at) break;
    }
  }
  if (awaitingPush(pushRow)) {
    assert.ok(
      pushRow.push_confirmed_at,
      `[9] q${rowId} is still integrated-awaiting-push with no push_confirmed_at `
      + `after a ${PUSH_CONFIRMATION_TIMEOUT_MS}ms bounded wait\n`
      + `push_state=${pushRow.integration_push_state} push_remote=${pushRow.push_remote} `
      + `push_ref=${pushRow.push_ref} push_error=${pushRow.push_error} push_result=${pushRow.push_result}\n`
      + `${context()}`,
    );
  }

  // (10) no unresolved integrity flag — advisory-only, per the harness contract
  if (snapshot.integrityFlags.length > 0) {
    advisory.push(
      `[10] q${rowId} has ${snapshot.integrityFlags.length} unresolved integrity_flags: `
      + snapshot.integrityFlags.map(flag => `${flag.class}/${flag.severity}`).join(', '),
    );
  }

  // (11) canonical branch content and a clean worktree
  const porcelain = await git(repo.work, 'status', '--porcelain=v1', '--untracked-files=all');
  const ignorable = porcelain
    .split(/\r?\n/)
    .filter(Boolean)
    .filter(line => !/\.worktrees\//.test(line));
  assert.deepEqual(
    ignorable, [],
    `[11] q${rowId} left the scratch repository dirty:\n${porcelain}\n${context()}`,
  );
  if (expectation === 'success' && expectedFile) {
    assert.equal(
      await gitOk(repo.work, 'cat-file', '-e', `${repo.branch}:${expectedFile}`), true,
      `[11] q${rowId} expected file '${expectedFile}' is absent from canonical branch ${repo.branch}\n`
      + `${await git(repo.work, 'log', '--oneline', '-5')}\n${context()}${logs().slice(-6000)}`,
    );
  } else if (expectation !== 'success' && expectedFile) {
    assert.equal(
      await gitOk(repo.work, 'cat-file', '-e', `${repo.branch}:${expectedFile}`), false,
      `[11] q${rowId} non-success variant leaked '${expectedFile}' onto ${repo.branch}\n${context()}`,
    );
  }

  return { snapshot, advisory };
}

// ── isolated server lifecycle ───────────────────────────────────────────────

/**
 * @param {object} options
 * @param {string} [options.completionLog]
 *   Project-level `completion_log` path. The default (`.orbit/COMPLETION_LOG.md`)
 *   sits under the scratch repo's `.gitignore`, so the completion-log projection
 *   can never stage or commit anything — which is why v1/v2/v3 observe no
 *   completion-log commits at all. Pass a TRACKED path (e.g.
 *   `COMPLETION_LOG.md`, created by makeRepo) to exercise the real landing.
 */
export async function startHarness({
  label, projectSettings = {}, settings = {}, completionLog = '.orbit/COMPLETION_LOG.md',
  serverEnvOverrides = {},
} = {}) {
  assert.equal(process.platform, 'win32', 'the pipeline acceptance harness targets the Windows PTY path');
  const state = await mkdtemp(path.join(os.tmpdir(), `orbit-pipeline-acceptance-${label}-`));
  const configDir = path.join(state, 'orbit-state');
  const poisonDir = path.join(state, 'provider-poison');
  const poisonMarker = path.join(state, 'PROVIDER_FALLTHROUGH.txt');
  await mkdir(configDir, { recursive: true });
  await mkdir(poisonDir, { recursive: true });

  // Any real provider launch is a hard failure signal, not a fallback.
  for (const executable of ['claude', 'codex', 'agy', 'gemini', 'aider']) {
    await writeFile(
      path.join(poisonDir, `${executable}.cmd`),
      `@echo ${executable}>>"${poisonMarker}"\r\n@exit /b 91\r\n`,
    );
  }

  const nodeId = '9a11c0de-0000-4000-8000-00000000ac01';
  await writeFile(path.join(configDir, 'node_id'), nodeId);

  const repo = await makeRepo(state, 'acceptance-project');
  const stubPath = path.join(configDir, 'pipeline-acceptance-stub-agent.mjs');
  await copyFile(path.join(fixtureDir, 'pipeline-acceptance-stub-agent.mjs'), stubPath);

  const localElectron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    usePTYAgents: true,
    settings: {
      requireQueueApproval: true,
      usePTYAgents: true,
      parallelMode: 'shared',
      maxParallelSessions: 3,
      maxGlobalParallelSessions: 3,
      codeImpactCheckEnabled: false,
      claudePath: path.join(poisonDir, 'claude.cmd'),
      // Without this the node has no numbering authority and every enqueue is
      // refused with PROMPT_NUMBER_AUTHORITY_UNAVAILABLE.
      promptNumberAuthorityNodeId: nodeId,
      smokeRunner: { enabled: true, command: localElectron, args: [stubPath] },
      ...settings,
    },
    modelTiers: {
      low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' },
    },
    projects: {
      [PROJECT]: {
        path: repo.work,
        completion_log: completionLog,
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { dependencyMode: 'none' },
          ...projectSettings,
        },
      },
    },
  }, null, 2));

  const runId = `pipeline-acceptance-${process.pid}-${label}`;
  const serverEnv = {
    ...baseEnv(),
    PATH: `${poisonDir};${process.env.PATH || ''}`,
    ELECTRON_RUN_AS_NODE: '1',
    ORBIT_CONFIG_DIR: configDir,
    ORBIT_RELEASE_GATE_CONFIG: configPath,
    ORBIT_RELEASE_GATE_PORT: '0',
    ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
    ORBIT_RELEASE_GATE_RUN_ID: runId,
    ORBIT_SMOKE_RUN_ID: runId,
    ORBIT_SMOKE_TOKEN: `token-${label}`,
    ORBIT_SMOKE_STARTED_AT_MS: String(Date.now() - 1000),
    ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
    // Keep the guard armed and pinned at the operator's real queue. The fixed
    // preload honours an inherited pin instead of recomputing it from this
    // child's scratch config dir.
    ORBIT_TEST_QUEUE_GUARD: '1',
    ORBIT_TEST_PRODUCTION_QUEUE_DB: path.join(os.homedir(), '.orbit', 'queue.db'),
    // Credential / proxy / browser poisoning: a leak into the agent child is a
    // test failure, so make every leaked value inert and detectable.
    CLAUDE_CONFIG_DIR: path.join(state, 'claude-auth-poison'),
    CODEX_HOME: path.join(state, 'codex-auth-poison'),
    GEMINI_CONFIG_DIR: path.join(state, 'gemini-auth-poison'),
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '*',
    BROWSER: path.join(poisonDir, 'browser-must-not-run.cmd'),
    CHROME_PATH: path.join(poisonDir, 'chrome-must-not-run.cmd'),
    ANTHROPIC_API_KEY: 'provider-secret-must-not-cross',
    OPENAI_API_KEY: 'provider-secret-must-not-cross',
    GOOGLE_API_KEY: 'provider-secret-must-not-cross',
    // Opt-in diagnostics only (e.g. ORBIT_DISPATCH_TIMING_FLOOR_MS for the
    // launch-latency suites). Applied last so a suite can widen instrumentation
    // without any suite being able to silently disarm the poison/guard vars
    // above unless it names them explicitly.
    ...serverEnvOverrides,
  };

  assert.equal(
    configDir.toLowerCase().startsWith(os.tmpdir().toLowerCase()), true,
    'refusing to launch: scratch config dir is not under the OS temp directory',
  );

  // Per-generation log capture: a respawn test must be able to attribute a log
  // line to the server generation that produced it.
  const generations = [];
  let output = '';
  const logs = () => output;

  const spawnServer = () => {
    const generation = { index: generations.length + 1, pid: null, output: '' };
    const spawned = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
      cwd: root,
      windowsHide: true,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    generation.pid = spawned.pid;
    generation.child = spawned;
    const capture = (chunk) => {
      const text = String(chunk || '');
      output += text;
      generation.output += text;
    };
    spawned.stdout.on('data', capture);
    spawned.stderr.on('data', capture);
    generations.push(generation);
    return { spawned, generation };
  };

  const awaitReady = async (generation, child) => waitFor(async () => {
    const match = generation.output.match(/RELEASE_GATE_READY (\d+)/);
    if (match) return match;
    if (child.exitCode != null) {
      assert.fail(`isolated server generation ${generation.index} exited ${child.exitCode}:\n${generation.output}`);
    }
    return null;
  }, { timeoutMs: 60_000, description: `isolated server generation ${generation.index} readiness`, logs: () => generation.output });

  const { spawned: firstChild, generation: firstGeneration } = spawnServer();

  const harness = {
    state,
    configDir,
    poisonDir,
    poisonMarker,
    repo,
    generations,
    child: firstChild,
    logs,
    baseUrl: '',

    /**
     * SIGKILL the CURRENT server process only. /T is deliberately omitted: a
     * respawn-adoption test must leave the agent PTY grandchildren alive, which
     * is exactly the production shape (Orbit dies, agents keep running).
     */
    async killServerHard() {
      const pid = harness.child?.pid;
      if (!pid) return null;
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true });
      } catch { /* already gone */ }
      await Promise.race([
        new Promise(resolve => harness.child.once('exit', resolve)),
        sleep(10_000),
      ]);
      return pid;
    },

    /** Start a NEW server generation against the SAME ORBIT_CONFIG_DIR. */
    async respawn() {
      const { spawned, generation } = spawnServer();
      harness.child = spawned;
      const ready = await awaitReady(generation, spawned);
      harness.baseUrl = `http://127.0.0.1:${ready[1]}`;
      return generation;
    },

    async stop() {
      for (const generation of generations) {
        const child = generation.child;
        if (!child || child.exitCode != null) continue;
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(4000)]);
        if (child.exitCode == null) {
          // Windows: SIGKILL on the parent leaves the PTY/agent grandchildren.
          try {
            await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
          } catch { /* already gone */ }
        }
      }
      await sleep(250);
      if (process.env.ORBIT_PIPELINE_ACCEPTANCE_KEEP_TEMP === '1') {
        process.stderr.write(`PRESERVED_PIPELINE_ACCEPTANCE_STATE ${state}\n`);
        return;
      }
      await rm(state, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
        .catch(() => { /* Windows can hold a handle briefly; scratch is disposable */ });
    },
  };

  try {
    const ready = await awaitReady(firstGeneration, firstChild);
    harness.baseUrl = `http://127.0.0.1:${ready[1]}`;
  } catch (error) {
    await harness.stop();
    throw error;
  }
  return harness;
}

export async function describeFailure(harness, error) {
  const orbitLog = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8')
    .catch(() => 'orbit.log unavailable');
  return new Error(
    `${error.stack || error}\n`
    + `Server exit: code=${harness.child?.exitCode} signal=${harness.child?.signalCode}\n`
    + `Server output:\n${harness.logs().slice(-8000)}\n`
    + `Orbit log:\n${orbitLog.slice(-20000)}`,
  );
}

export async function assertNoRealProviderLaunched(harness) {
  await assert.rejects(
    readFile(harness.poisonMarker, 'utf8'),
    /ENOENT/,
    'a real provider CLI was launched instead of the release-gate stub runner',
  );
}

export const settled = async (baseUrl, id) => {
  const row = await rowById(baseUrl, id);
  return SETTLED_STATUSES.has(String(row.status || '').trim().toLowerCase()) ? row : null;
};

// ── wedge forensics ─────────────────────────────────────────────────────────

/**
 * Classify a row that failed to settle. The distinction this harness exists to
 * make is "the stub never produced the evidence" (harness bug) versus "the stub
 * produced the evidence, the stream carried it, and the pipeline did not act on
 * it" (reproduced production wedge).
 */
export async function captureWedgeEvidence(harness, rowId, { label }) {
  const snapshot = durableSnapshot(harness.configDir, rowId);
  const row = snapshot.row || {};
  const processes = await request(harness.baseUrl, `/agent/processes?project=${PROJECT}`, { expectOk: false })
    .catch(() => []);
  const owners = (Array.isArray(processes) ? processes : [])
    .filter(entry => Number(entry.queueRowId) === Number(rowId))
    .map(entry => ({
      pid: entry.pid, running: entry.running, ptyMode: entry._ptyMode, spawnMode: entry._spawnMode,
    }));
  const orbitLog = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');
  const rowLog = orbitLog
    .split(/\r?\n/)
    .filter(line => new RegExp(`\\bq${rowId}\\b|/#${row.prompt_number || ' '}\\b`).test(line))
    .slice(-90)
    .join('\n');
  const stdoutHasReport = /<completion_report>/.test(harness.logs());
  const backpressure = (orbitLog.match(/degraded|paused|backlog|dropped/gi) || []).length;

  const verdict = row.report_seen_at
    ? 'REPORT INGESTED but the row never settled — settlement/finalizer wedge'
    : stdoutHasReport
      ? 'REPORT PRESENT IN SCROLLBACK but prompts.report_seen_at is NULL — report-loss wedge (live scanner did not ingest it)'
      : 'NO REPORT VISIBLE ANYWHERE — inconclusive; likely a harness/stub bug rather than a pipeline defect';

  return {
    text: [
      `WEDGE ${label} q${rowId}: ${verdict}`,
      `row.status=${row.status} launch_stage=${row.launch_stage} verdict=${row.verdict}`,
      `report_seen_at=${row.report_seen_at} report_status=${row.report_status} reported_commit_hash=${row.reported_commit_hash}`,
      `commit_verified_hash=${row.commit_verified_hash} integrated_commit_hash=${row.integrated_commit_hash}`,
      `owner_pid=${row.owner_pid} owner_session_id=${row.owner_session_id}`,
      `finalizing_started_at=${row.finalizing_started_at} finalizing_deadline_at=${row.finalizing_deadline_at}`,
      `live agent processes for this row: ${JSON.stringify(owners)}`,
      `verdict history: ${JSON.stringify(snapshot.verdictHistory)}`,
      `report block seen on the server's own stdout capture: ${stdoutHasReport}`,
      `orbit.log lines mentioning degraded/paused/backlog/dropped: ${backpressure}`,
      '--- orbit.log (row-scoped tail) ---',
      rowLog || '(no row-scoped log lines)',
    ].join('\n'),
    verdict,
    row,
  };
}

/**
 * Wait for settlement; on timeout, fail with a fully classified wedge report
 * rather than a bare timeout.
 */
export async function waitForSettlementOrWedge(harness, rowId, { timeoutMs, label }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await settled(harness.baseUrl, rowId);
    if (row) return row;
    await sleep(500);
  }
  const evidence = await captureWedgeEvidence(harness, rowId, { label });
  assert.fail(
    `${label} q${rowId} did not settle within ${timeoutMs}ms.\n${evidence.text}\n`
    + `--- server stdout tail ---\n${harness.logs().slice(-6000)}`,
  );
  return null;
}
