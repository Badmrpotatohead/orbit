// ============================================================
// Orbit — Apollo Verify Bindings (Phase 6 — Coordinator Verification)
// ============================================================
// Read-only bindings that mechanically verify a Coordinator Mode
// subtask's completion claims against ground truth in the repo.
//
// All model calls route to the verification tier — Flash via the
// Sivants AI Engine proxy ONLY. Never a premium model, never a BYOK
// Google key. If no Sivants session is available the interpretive
// layer degrades to VERIFY_UNAVAILABLE; the deterministic layer is
// unaffected.
//
// Layer 1 (deterministic) is pure code — git diff + grep + line
// reads. Layer 2 (interpretive) is the single Flash call, used only
// for what code cannot mechanically assess.

import path from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from '../../instrumented-child-process.js';
import { log } from '../../logger.js';
import { getAiAccessGate } from '../../ai-access-gate.js';
import { getSivantsModel, loadConfig } from '../../config.js';
import { getSecret, isVaultInitialized } from '../../vault.js';
import {
  getCoordinator,
  getSubtasksByCoordinator,
  getSubtaskById,
  setSubtaskVerification,
} from '../../queue.js';

// ── Injectable command runner ────────────────────────────────────────────────
// Real runs use spawnSync with an arg array — shell: false always, so a claim
// pattern can never be shell-interpolated. Tests override via _setRunCmd.
export let _runCmd = (cmd, args, cwd) =>
  spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 20 * 1024 * 1024,
    ...(process.platform === 'win32' && { windowsHide: true }),
  });

/** Test injection only — replace the command runner with a mock. */
export function _setRunCmd(fn) { _runCmd = fn; }

// ── Verification model timeout (interpretive layer) ──────────────────────────
const FLASH_TIMEOUT_MS = 15_000;

// In-flight verification tracking — subtaskIds currently being verified. The
// Gate 2 endpoint reads this to answer { pending: true }.
const _inFlight = new Set();

// ── Helpers ──────────────────────────────────────────────────────────────────

function resolveProjectDir(projectSlug) {
  const config = loadConfig();
  const project = config.projects?.[projectSlug];
  if (!project) throw new Error(`Project '${projectSlug}' not found`);
  if (!project.path) throw new Error(`Project '${projectSlug}' has no path configured`);
  return project.path;
}

// ── orbit.verify.gitDiff ─────────────────────────────────────────────────────

/**
 * Run `git diff HEAD` (or `git diff {ref}`) in the project directory.
 * @param {string} projectSlug
 * @param {string} [ref] — a ref or range (e.g. "abc123~1..abc123"); defaults to HEAD
 */
export function gitDiff(projectSlug, ref) {
  let projectDir;
  try { projectDir = resolveProjectDir(projectSlug); }
  catch (err) { return { status: 'failed_recoverable', reason: err.message }; }

  const args = ['-C', projectDir, '--no-pager', 'diff', '--no-color', ref || 'HEAD'];
  const res = _runCmd('git', args, projectDir);
  if (res.error || (res.status !== 0 && !res.stdout)) {
    const reason = (res.stderr || res.error?.message || `git diff failed (status ${res.status})`).trim();
    return { status: 'failed_recoverable', reason };
  }
  const diff = res.stdout || '';
  const filesChanged = (diff.match(/^diff --git /gm) || []).length;
  return { status: 'ok', data: { diff, filesChanged, ref: ref || 'HEAD' } };
}

// ── orbit.verify.gitDiffStat ─────────────────────────────────────────────────

/**
 * Run `git diff --numstat HEAD` (or with ref) — machine-readable per-file
 * insertion/deletion counts.
 * @param {string} projectSlug
 * @param {string} [ref]
 */
export function gitDiffStat(projectSlug, ref) {
  let projectDir;
  try { projectDir = resolveProjectDir(projectSlug); }
  catch (err) { return { status: 'failed_recoverable', reason: err.message }; }

  const args = ['-C', projectDir, '--no-pager', 'diff', '--numstat', '--no-color', ref || 'HEAD'];
  const res = _runCmd('git', args, projectDir);
  if (res.error || (res.status !== 0 && !res.stdout)) {
    const reason = (res.stderr || res.error?.message || `git diff --stat failed (status ${res.status})`).trim();
    return { status: 'failed_recoverable', reason };
  }
  const files = [];
  for (const line of String(res.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    // "-" appears for binary files — treat as 0.
    const insertions = cols[0] === '-' ? 0 : (parseInt(cols[0], 10) || 0);
    const deletions = cols[1] === '-' ? 0 : (parseInt(cols[1], 10) || 0);
    files.push({ path: cols.slice(2).join('\t'), insertions, deletions });
  }
  return { status: 'ok', data: { files } };
}

// ── orbit.verify.grepCount ───────────────────────────────────────────────────

/**
 * Count literal-string occurrences of `pattern` across `paths`. Uses
 * `grep -F -o -e {pattern}` — `-F` forces literal (no regex), `-e` passes the
 * pattern as a separate argument so it is never shell-interpolated.
 * @param {string} projectSlug
 * @param {string} pattern
 * @param {string[]} paths — project-relative file paths
 */
export function grepCount(projectSlug, pattern, paths) {
  const projectDir = resolveProjectDir(projectSlug);

  // Path containment check — resolvedProject MUST include the trailing
  // path.sep so "/project-other/file" cannot pass a "/project" prefix check.
  const resolvedProject = path.resolve(projectDir) + path.sep;
  const resolvedPaths = [];
  for (const p of (paths || [])) {
    const resolvedP = path.resolve(projectDir, p);
    if (!resolvedP.startsWith(resolvedProject)) {
      throw new Error(`Path traversal rejected: ${p}`);
    }
    resolvedPaths.push(resolvedP);
  }
  if (resolvedPaths.length === 0) {
    return { status: 'failed_recoverable', reason: 'no paths provided' };
  }

  // -F literal, -o one match per line, -e pattern as a separate argument,
  // -- terminates option parsing before the file list.
  const args = ['-F', '-o', '-e', String(pattern), '--', ...resolvedPaths];
  const res = _runCmd('grep', args, projectDir);

  if (res.error) {
    return { status: 'failed_recoverable', reason: `grep unavailable: ${res.error.message}` };
  }
  // grep exit codes: 0 = matched, 1 = no match, >=2 = real error.
  if (typeof res.status === 'number' && res.status >= 2) {
    return {
      status: 'failed_recoverable',
      reason: (res.stderr || `grep failed (status ${res.status})`).trim(),
    };
  }
  const count = res.status === 1
    ? 0
    : String(res.stdout || '').split('\n').filter(Boolean).length;
  return { status: 'ok', data: { count, pattern, paths } };
}

// ── orbit.verify.subtaskClaims ───────────────────────────────────────────────

/**
 * Read structured completion claims for a subtask from queue.db. Returns
 * { data: null } when the agent emitted no structured claims (the current
 * degraded-but-useful mode — agents emit free-form notes until a separate
 * prompt teaches them to emit the structured claim shape).
 * @param {number} coordinatorRunId
 * @param {number} subtaskId
 */
export function subtaskClaims(coordinatorRunId, subtaskId) {
  let subtask;
  try { subtask = getSubtaskById(subtaskId); }
  catch (err) { return { status: 'failed_recoverable', reason: err.message }; }

  if (!subtask || subtask.coordinator_id !== coordinatorRunId) {
    return {
      status: 'failed_recoverable',
      reason: `Subtask ${subtaskId} not found in coordinator run ${coordinatorRunId}`,
    };
  }

  let parsed = null;
  if (subtask.claims) {
    try { parsed = JSON.parse(subtask.claims); } catch { parsed = null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'ok', data: null };
  }

  return {
    status: 'ok',
    data: {
      filesModified: Array.isArray(parsed.filesModified) ? parsed.filesModified : [],
      integrationPatterns: Array.isArray(parsed.integrationPatterns) ? parsed.integrationPatterns : [],
      failureConditions: Array.isArray(parsed.failureConditions) ? parsed.failureConditions : [],
      lineNumbers: Array.isArray(parsed.lineNumbers) ? parsed.lineNumbers : [],
      rawNotes: typeof parsed.rawNotes === 'string' ? parsed.rawNotes : '',
    },
  };
}

// ── Interpretive layer (Flash via Sivants AI Engine) ─────────────────────────

const VERIFY_SYSTEM_PROMPT = `You are reviewing an AI agent's work. You have the agent's completion notes, the git
diff, and the results of mechanical checks. Your job is to identify divergences the
mechanical checks could not catch — semantic gaps, missing integrations implied by the
notes but absent from the diff, unclaimed changes that look suspicious.

Be terse and factual. Do not evaluate code quality or design choices.

Output ONLY a JSON array. Each entry is either:
{ "finding": "brief description", "status": "VERIFIED" }  // notes match diff
{ "finding": "brief description", "status": "DIVERGENCE", "detail": "what's missing or unexpected" }

Return empty array [] if notes align with diff and no semantic gaps are found.
No preamble, no markdown fences.`;

/**
 * Call the verification model — Flash via the Sivants AI Engine proxy ONLY.
 * Never falls back to a BYOK Google key (that would defeat the independence
 * requirement and the no-premium-opt-in rule). Throws on any failure so the
 * caller can mark the interpretive layer VERIFY_UNAVAILABLE.
 */
async function callVerificationFlash(systemPrompt, userText, signal) {
  // #8581 — not an allowed paid call type: refused before any request.
  await getAiAccessGate().authorizeSivantsProxy({ callType: 'bindings_verify' });
  let jwt = null;
  try { if (isVaultInitialized()) jwt = getSecret('sivants-jwt') || null; }
  catch { jwt = null; }
  if (!jwt) throw new Error('Sivants AI Engine unavailable — no Sivants session');

  let res;
  try {
    res = await fetch('https://api.sivants.com/flash/proxy', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: getSivantsModel('qa_check', loadConfig()),
        messages: [{ role: 'user', parts: [{ text: userText }] }],
        system: systemPrompt,
        max_tokens: 2048,
      }),
      ...(signal && { signal }),
    });
  } catch (err) {
    throw new Error(`Sivants AI Engine unreachable: ${err.message}`);
  }
  if (!res.ok) throw new Error(`Flash proxy error ${res.status}`);
  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

/**
 * Parse the interpretive layer's response. Strips ```json fences, extracts the
 * first balanced [...] array, attempts JSON.parse. Returns null on any parse
 * failure (caller marks PARSE_FAILED) — never returns a "VERIFIED" guess.
 */
function parseInterpretive(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  const first = cleaned.indexOf('[');
  const last = cleaned.lastIndexOf(']');
  if (first === -1 || last === -1 || last < first) return null;
  let arr;
  try { arr = JSON.parse(cleaned.slice(first, last + 1)); }
  catch { return null; }
  if (!Array.isArray(arr)) return null;
  return arr
    .filter(x => x && typeof x === 'object' && typeof x.finding === 'string')
    .map(x => ({
      finding: String(x.finding).slice(0, 300),
      status: x.status === 'DIVERGENCE' ? 'DIVERGENCE' : 'VERIFIED',
      ...(typeof x.detail === 'string' && x.detail ? { detail: x.detail.slice(0, 500) } : {}),
    }));
}

// ── Deterministic helpers ────────────────────────────────────────────────────

/** Read a single 1-indexed line from a project-relative file. Null on any failure. */
function readFileLine(projectSlug, relFile, lineNum) {
  try {
    const projectDir = resolveProjectDir(projectSlug);
    const resolvedProject = path.resolve(projectDir) + path.sep;
    const resolved = path.resolve(projectDir, relFile);
    if (!resolved.startsWith(resolvedProject)) return null;
    const content = readFileSync(resolved, 'utf8');
    const lines = content.split(/\r?\n/);
    const n = Number(lineNum);
    if (!Number.isInteger(n) || n < 1 || n > lines.length) return null;
    return lines[n - 1];
  } catch { return null; }
}

/**
 * Verify a single subtask — Layer 1 (deterministic) then Layer 2 (interpretive).
 * Returns the per-subtask report object.
 */
async function verifySubtask(runId, projectSlug, subtask) {
  const t0 = Date.now();
  const subtaskId = subtask.id;
  const subtaskTitle = subtask.title;

  // The diff range that isolates this subtask's own commit. Falls back to HEAD
  // when no commit hash was recorded (subtask committed nothing detectable).
  const ref = subtask.commit_hash ? `${subtask.commit_hash}~1..${subtask.commit_hash}` : null;

  // ── Layer 1 — Deterministic ────────────────────────────────────────────────
  const claimsRes = subtaskClaims(runId, subtaskId);
  const claims = (claimsRes.status === 'ok') ? claimsRes.data : null;

  const diffStatRes = gitDiffStat(projectSlug, ref);
  const diffStatFiles = (diffStatRes.status === 'ok') ? diffStatRes.data.files : [];

  const deterministicChecks = [];

  if (claims) {
    // File-presence checks.
    for (const f of claims.filesModified) {
      const norm = String(f).replace(/\\/g, '/');
      const hit = diffStatFiles.find(df =>
        df.path.replace(/\\/g, '/') === norm && (df.insertions + df.deletions) > 0);
      deterministicChecks.push({
        claim: `file modified: ${f}`,
        type: 'file',
        status: hit ? 'VERIFIED' : 'MISSING',
        actual: hit
          ? `+${hit.insertions} -${hit.deletions}`
          : 'not present in diff stat',
      });
    }
    // Integration-pattern checks — grep count vs expected.
    for (const ip of claims.integrationPatterns) {
      let gc;
      try { gc = grepCount(projectSlug, ip.pattern, [ip.file]); }
      catch (err) { gc = { status: 'failed_recoverable', reason: err.message }; }
      if (gc.status === 'ok') {
        const actual = gc.data.count;
        const expected = Number(ip.expectedCount) || 0;
        deterministicChecks.push({
          claim: `pattern "${ip.pattern}" in ${ip.file} (expect ${expected})`,
          type: 'pattern',
          status: actual >= expected ? 'VERIFIED' : 'DIVERGENCE',
          actual: `found ${actual}`,
          file: ip.file,
        });
      } else {
        deterministicChecks.push({
          claim: `pattern "${ip.pattern}" in ${ip.file}`,
          type: 'pattern',
          status: 'DIVERGENCE',
          actual: `could not grep: ${gc.reason}`,
          file: ip.file,
        });
      }
    }
    // Line-content checks — exact content at a claimed line number.
    for (const ln of claims.lineNumbers) {
      const actualLine = readFileLine(projectSlug, ln.file, ln.line);
      const match = actualLine != null
        && actualLine.trim() === String(ln.expectedContent).trim();
      deterministicChecks.push({
        claim: `${ln.file}:${ln.line} contains "${ln.expectedContent}"`,
        type: 'line',
        status: match ? 'VERIFIED' : 'DIVERGENCE',
        actual: actualLine == null ? 'line not readable' : actualLine.trim().slice(0, 200),
        file: ln.file,
        line: ln.line,
      });
    }
  }

  // ── Layer 2 — Interpretive (Flash) ─────────────────────────────────────────
  let interpretiveFindings = [];
  let interpretiveStatus = 'ok';
  const rawNotes = claims?.rawNotes || '';

  // Only call Flash when there are structured claims carrying free-form notes
  // to assess. With no claims (the current degraded mode) there is nothing
  // semantic for the interpretive layer to check — diff-stat alone is recorded.
  if (claims && rawNotes) {
    const diffRes = gitDiff(projectSlug, ref);
    let diffText = (diffRes.status === 'ok') ? diffRes.data.diff : '';
    if (diffText.length > 8000) {
      diffText = diffText.slice(0, 4000) + '\n...[diff truncated]...\n' + diffText.slice(-4000);
    }
    const userText = [
      'AGENT COMPLETION NOTES:',
      rawNotes,
      '',
      'GIT DIFF:',
      diffText || '(no diff available)',
      '',
      'MECHANICAL CHECK RESULTS:',
      JSON.stringify(deterministicChecks, null, 2),
    ].join('\n');

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), FLASH_TIMEOUT_MS);
    let raw = '';
    try {
      raw = await callVerificationFlash(VERIFY_SYSTEM_PROMPT, userText, ac.signal);
    } catch (err) {
      interpretiveStatus = 'VERIFY_UNAVAILABLE';
      log(`[apollo-verify] run_${runId} subtask_${subtaskId} interpretive layer unavailable — ${err.message}`);
    } finally {
      clearTimeout(timer);
    }

    if (interpretiveStatus === 'ok') {
      const parsed = parseInterpretive(raw);
      if (parsed === null) {
        interpretiveStatus = 'PARSE_FAILED';
        log(`[apollo-verify] run_${runId} subtask_${subtaskId} parse failure | raw: ${String(raw).slice(0, 500)}`);
      } else {
        interpretiveFindings = parsed;
      }
    }
  }

  // ── Assemble report + overall status ───────────────────────────────────────
  const claimsChecked = deterministicChecks.length;
  const detDivergences = deterministicChecks
    .filter(c => c.status === 'DIVERGENCE' || c.status === 'MISSING').length;
  const interpDivergences = interpretiveFindings
    .filter(f => f.status === 'DIVERGENCE').length;
  const divergences = detDivergences + interpDivergences;

  let status;
  if (divergences > 0) {
    status = 'DIVERGENCE';
  } else if (interpretiveStatus === 'PARSE_FAILED') {
    status = 'PARSE_FAILED';
  } else if (interpretiveStatus === 'VERIFY_UNAVAILABLE') {
    status = 'VERIFY_UNAVAILABLE';
  } else if (!claims && interpretiveFindings.length === 0) {
    status = 'NO_CLAIMS';
  } else {
    status = 'VERIFIED';
  }

  const durationMs = Date.now() - t0;
  const report = {
    subtaskId,
    subtaskTitle,
    claimsChecked,
    divergences,
    status,
    deterministicChecks,
    interpretiveFindings,
    interpretiveStatus,
    diffStatFiles,
    verifiedAt: new Date().toISOString(),
  };

  // ── Audit log — one entry per subtask, every status value ──────────────────
  const interpField = interpretiveStatus === 'ok'
    ? String(interpretiveFindings.length)
    : interpretiveStatus === 'VERIFY_UNAVAILABLE' ? 'unavailable' : 'parse_failed';
  const modelField = (claims && rawNotes && interpretiveStatus !== 'VERIFY_UNAVAILABLE')
    ? 'gemini-flash' : 'none';
  let line = `[apollo-verify] run_${runId} subtask_${subtaskId} status=${status}`
    + ` det=${claimsChecked} interp=${interpField} divergences=${divergences}`
    + ` model=${modelField} duration=${(durationMs / 1000).toFixed(1)}s`;
  if (interpretiveStatus === 'VERIFY_UNAVAILABLE') line += ` timeout=${FLASH_TIMEOUT_MS / 1000}s`;
  log(line);

  return report;
}

// ── orbit.verify.verifyCoordinatorRun ────────────────────────────────────────

/**
 * Verify a Coordinator run. For each completed subtask, runs the two-layer
 * verification and persists the report to the subtask's `verification` column.
 *
 * @param {number} coordinatorRunId
 * @param {{ subtaskId?: number }} [opts] — when subtaskId is given, only that
 *   subtask is verified (used by the auto-trigger on a single completion).
 */
export async function verifyCoordinatorRun(coordinatorRunId, opts = {}) {
  const coordinator = getCoordinator(coordinatorRunId);
  if (!coordinator) {
    return { status: 'failed_recoverable', reason: `Coordinator run ${coordinatorRunId} not found` };
  }
  const projectSlug = coordinator.project;

  let allSubtasks;
  try { allSubtasks = getSubtasksByCoordinator(coordinatorRunId); }
  catch (err) { return { status: 'failed_recoverable', reason: err.message }; }

  const targetSubtasks = opts.subtaskId
    ? allSubtasks.filter(s => s.id === opts.subtaskId)
    : allSubtasks.filter(s => s.status === 'completed');

  for (const s of targetSubtasks) _inFlight.add(s.id);

  const reports = [];
  try {
    for (const subtask of targetSubtasks) {
      let report;
      try {
        report = await verifySubtask(coordinatorRunId, projectSlug, subtask);
      } catch (err) {
        // A hard failure inside verification must not poison the run — record
        // a VERIFY_UNAVAILABLE report so Gate 2 still sees something.
        log(`[apollo-verify] run_${coordinatorRunId} subtask_${subtask.id} status=VERIFY_UNAVAILABLE det=0 interp=unavailable — ${err.message}`);
        report = {
          subtaskId: subtask.id,
          subtaskTitle: subtask.title,
          claimsChecked: 0,
          divergences: 0,
          status: 'VERIFY_UNAVAILABLE',
          deterministicChecks: [],
          interpretiveFindings: [],
          interpretiveStatus: 'VERIFY_UNAVAILABLE',
          diffStatFiles: [],
          verifiedAt: new Date().toISOString(),
        };
      }
      try { setSubtaskVerification(subtask.id, report); }
      catch (err) {
        log(`[apollo-verify] run_${coordinatorRunId} subtask_${subtask.id} — failed to persist verification: ${err.message}`);
      }
      reports.push(report);
    }
  } finally {
    for (const s of targetSubtasks) _inFlight.delete(s.id);
  }

  return { status: 'ok', data: { subtasks: reports } };
}

/**
 * True if any subtask of the given coordinator run is currently being verified.
 * The Gate 2 endpoint uses this to answer { pending: true }.
 * @param {number} coordinatorRunId
 */
export function isVerificationInFlight(coordinatorRunId) {
  if (_inFlight.size === 0) return false;
  let subtasks;
  try { subtasks = getSubtasksByCoordinator(coordinatorRunId); }
  catch { return false; }
  return subtasks.some(s => _inFlight.has(s.id));
}
