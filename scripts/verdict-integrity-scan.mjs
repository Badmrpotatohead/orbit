#!/usr/bin/env node
// Verdict-integrity scanner (#4756).
// Detects FALSE-FAIL (❌/⚠️ entries backed by a real tagged non-chore commit)
// and GHOST (✅ entries whose recorded commit hash is absent from the repo).
//
// READ-ONLY against all project repos and completion logs. The scheduler adds
// --heal, which may correct a queue verdict only after the separate proof-only
// reconciler confirms the tagged commit is an ancestor of canonical HEAD.
//
// Outputs:
//   context/audits/verdict-integrity-latest.md  — overwritten each run (report)
//   ~/.orbit/verdict-integrity-status.json      — overwritten each run (counts)
//
// Usage: node scripts/verdict-integrity-scan.mjs [--days N] [--historical-cutoff ISO-8601] [--heal]
// Exports: runScan() for use by src/verdict-integrity-scheduler.js

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runGitInWorker } from '../src/git-executor.js';
import { partitionProjectsForInspection } from '../src/project-inspection-authority.js';
import {
  resolveCompletionVerdictAuthority,
  verdictLabelFromRow,
} from '../src/completion-verdict-authority.js';
import { resolveCommitEvidenceAtRecord } from '../src/commit-evidence-resolution.js';

// SQLite driver resolved LAZILY and dual-runtime (June dual-runtime gotcha):
// better-sqlite3 here is electron-rebuilt, so it loads in the server process
// (where the nightly scheduler runs this) but NOT under plain node — a CLI
// run would silently lose the status-desync check. Fall back to node:sqlite
// so both contexts work; never import a driver at module top level.
async function _openQueueDbReadonly(dbPath) {
  try {
    const { default: Database } = await import('better-sqlite3');
    return { db: new Database(dbPath, { readonly: true }), close: (d) => d.close() };
  } catch {
    const { DatabaseSync } = await import('node:sqlite');
    let db;
    try { db = new DatabaseSync(dbPath, { readOnly: true }); }
    catch { db = new DatabaseSync(dbPath); }
    return { db, close: (d) => d.close() };
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ORBIT_DIR = join(homedir(), '.orbit');
const ORBIT_PROJECT_DIR = resolve(__dirname, '..');
const COMPLETION_AUTHORITY_GOLDEN_DIR = join(ORBIT_PROJECT_DIR, 'tests', 'fixtures', 'completion-verdict-authority');

const DEFAULT_WINDOW_DAYS = 14;
// Entries before this date predate the commit-identity and integrated-commit
// fixes. They remain visible as historical findings, but are not actionable
// live disagreements unless an operator moves the cutoff through config/CLI.
export const DEFAULT_HISTORICAL_CUTOFF = '2026-08-01T00:00:00.000Z';
const HISTORICAL_GHOST_REASON = 'These entries predate the commit-identity and integrated-commit fixes; their missing hashes are treated as historical and unrepairable, so they are excluded from the live disagreement total.';

// #5093 deterministic golden-fixture evaluator. It is deliberately pure and
// receives captured rows/entries as data, so regression tests never read the
// mutable live queue DB. The production scanner can use the same result shape
// when surfacing completion-authority conflicts.
export function evaluateCompletionAuthoritySnapshot(snapshot = {}) {
  const row = snapshot.queueRow || {};
  let terminalReason = null;
  try {
    terminalReason = typeof row.terminal_reason === 'string'
      ? JSON.parse(row.terminal_reason)
      : (row.terminal_reason || row.terminalReason || null);
  } catch { terminalReason = null; }
  const decision = resolveCompletionVerdictAuthority({
    row,
    entries: snapshot.completionEntries || [],
    duplicatePromptIdentifiers: snapshot.duplicatePromptIdentifiers
      ? new Set(snapshot.duplicatePromptIdentifiers)
      : null,
  });
  const before = {
    status: row.status || null,
    terminalReason,
    verdictSource: row.verdict_source || null,
    label: verdictLabelFromRow(row, terminalReason),
  };
  const after = decision.authoritative
    ? {
        status: decision.status,
        terminalReason: decision.terminalReason,
        verdictSource: 'completion_log',
        label: decision.verdictLabel,
      }
    : before;
  return {
    decision,
    before,
    after,
    terminalRowInScope: !['pending', 'pending_approval', 'queued', 'waiting', 'running', 'launching', 'retrying'].includes(String(row.status || '').toLowerCase()),
    canonicalChanged: before.status !== after.status
      || String(before.terminalReason?.state || '') !== String(after.terminalReason?.state || ''),
  };
}

export function runCompletionAuthorityGoldenFixtures() {
  const names = [
    'git-shipped-db-failed',
    'completed-unverified-audit',
    'recheck-downgrade',
    'multi-candidate-collision',
  ];
  const results = Object.fromEntries(names.map(name => {
    const snapshot = JSON.parse(readFileSync(join(COMPLETION_AUTHORITY_GOLDEN_DIR, `${name}.json`), 'utf8'));
    return [name, evaluateCompletionAuthoritySnapshot(snapshot)];
  }));
  const shipped = results['git-shipped-db-failed'];
  if (!shipped.decision.authoritative || shipped.after.status === 'failed' || shipped.after.terminalReason?.state !== 'SHIPPED') {
    throw new Error('Golden invariant failed: unique Shipped completion result coexists with a failed row');
  }
  if (!results['completed-unverified-audit'].terminalRowInScope) {
    throw new Error('Golden invariant failed: COMPLETED_UNVERIFIED row fell outside the reconciliation sweep');
  }
  const downgrade = results['recheck-downgrade'];
  if (downgrade.after.terminalReason?.state !== 'SHIPPED' || downgrade.after.status !== 'completed') {
    throw new Error('Golden invariant failed: /recheck downgraded a recorded Shipped result');
  }
  const collision = results['multi-candidate-collision'];
  if (collision.decision.authoritative || collision.decision.reason !== 'no-queue-row-match' || collision.after.status !== collision.before.status) {
    throw new Error('Golden invariant failed: prompt-only collision was auto-healed');
  }
  return { fixtureCount: names.length, passed: true };
}

// This gate runs with the existing verdict-integrity checks. It is pure and
// deterministic: production still asks the project's real Git repository, while
// the fixture pins both sides of the contract (the historical fabricated value
// and a legitimate abbreviation).
export function runCommitEvidenceRecordGoldenFixtures() {
  const fullHash = 'a17c0de1234567890abcdef1234567890abcdef1';
  const runGit = (args) => {
    const spec = String(args?.at(-1) || '');
    if (spec === 'a17c0de^{commit}') return { status: 0, stdout: `${fullHash}\n`, stderr: '' };
    return { status: 128, stdout: '', stderr: `fatal: Not a valid object name ${spec}` };
  };
  const fabricated = resolveCommitEvidenceAtRecord({
    projectRoot: '/fixture/project',
    hash: '8a4b2c1d',
    runGit,
  });
  if (fabricated.verified || fabricated.accepted || fabricated.reason !== 'commit-not-found') {
    throw new Error(`Golden invariant failed: 8a4b2c1d settled as verified commit evidence (${fabricated.message})`);
  }
  if (!/Commit evidence refused as verified settlement evidence: 8a4b2c1d/.test(fabricated.message)) {
    throw new Error(`Golden invariant failed: fabricated-hash refusal message missing (${fabricated.message})`);
  }

  const legitimateShort = resolveCommitEvidenceAtRecord({
    projectRoot: '/fixture/project',
    hash: 'a17c0de',
    runGit,
  });
  if (!legitimateShort.verified || legitimateShort.resolvedHash !== fullHash) {
    throw new Error(`Golden invariant failed: resolvable short hash was refused (${legitimateShort.message})`);
  }
  return { fixtureCount: 2, passed: true, fabricated, legitimateShort };
}

// ─── Canonicalization (same logic as canonicalPromptTagLabel in 882e56d1) ────
// Strips leading zeros from numeric part, keeps letter suffix.
// "#017" → "17"; "#170" → "170"; "#4755a" → "4755a"
function canonicalPromptTagLabel(value) {
  const v = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  const m = v.match(/^0*(\d+)([a-z]*)(~\d+)?$/);
  return m ? `${m[1]}${m[2]}${m[3] || ''}` : v;
}

export function detectNumberingJumps(entries, {
  project = 'project',
  threshold = 10,
  suppressedRanges = [],
} = {}) {
  const parsed = (entries || []).map((entry) => {
    const label = canonicalPromptTagLabel(entry?.number);
    const match = label.match(/^(\d+)([a-z]*)(~\d+)?$/);
    return match ? { label, number: Number(match[1]), suffix: `${match[2]}${match[3] || ''}` } : null;
  });
  const suppressed = (number) => suppressedRanges.some(([start, end]) => (
    Number.isFinite(start) && Number.isFinite(end) && number >= start && number <= end
  ));
  const jumps = [];

  for (let index = 1; index < parsed.length; index += 1) {
    const previous = parsed[index - 1];
    const current = parsed[index];
    if (!previous || !current || previous.number === current.number) continue;
    const delta = current.number - previous.number;
    if (delta <= threshold || suppressed(previous.number) || suppressed(current.number)) continue;
    jumps.push({
      project,
      from: previous.label,
      to: current.label,
      fromNumber: previous.number,
      toNumber: current.number,
      delta,
      warning: `completion numbering for ${project} jumped +${delta} (#${previous.label} → #${current.label})`,
    });
  }

  return jumps;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build a regex matching #N (zero-pad tolerant) in a commit subject.
// Same boundary guard as resolveAttributedCommit: (?![a-z\d]) stops "#248"
// matching inside "#2480"; 0* absorbs zero-padded tags like "#017".
function promptTagRegex(promptNumber) {
  const label = canonicalPromptTagLabel(promptNumber);
  if (!label) return null;
  return new RegExp(
    `(?:#|Prompt\\s*#|prompt\\s*#)0*${escapeRegex(label)}(?![a-z\\d~])`,
    'i',
  );
}

// ─── Chore detection (message-only subset of isBookkeepingOnlyCommit) ────────
function isChoreSubject(subject) {
  const s = String(subject || '');
  return /\[orbit-auto\]/i.test(s)
    || /completion[_ -]log/i.test(s)
    || /^\s*MCP:/i.test(s)
    || /rebuild completion log/i.test(s)
    || /de-?mojibake/i.test(s)
    || (/\[vercel skip\]/i.test(s) && /^chore/i.test(s.trimStart()));
}

// ─── Completion log parsers ───────────────────────────────────────────────────

// Compact log: | #N | ✅/❌/⚠️/❓ | description | commit | date |
function parseCompactLog(text, cutoff) {
  const entries = [];
  for (const line of text.split('\n')) {
    // Anchored at | to skip header/comment lines
    const m = line.match(/^\|\s*(#\d+(?:[a-z]+)?(?:~\d+)?)\s*\|\s*([✅❌⚠️❓✓✗]?[^\|]{0,6}?)\s*\|\s*([^|]+?)\s*\|\s*([0-9a-f]{4,64}|none)\s*\|\s*([^|]+?)\s*\|/iu);
    if (!m) continue;
    const number = m[1].replace(/^#/, '').trim();
    const statusRaw = m[2].trim();
    const commit = m[4].trim();
    const date = m[5].trim();
    if (!number || !date) continue;
    const entryMs = new Date(date).getTime();
    if (!Number.isFinite(entryMs) || entryMs < cutoff) continue;
    const status = /✅/.test(statusRaw) ? 'shipped'
      : /❌/.test(statusRaw) ? 'failed'
      : /⚠️/.test(statusRaw) ? 'partial'
      : /❓/.test(statusRaw) ? 'partial'
      : 'unknown';
    entries.push({ number, status, commit, date, entryMs });
  }
  return entries;
}

// Archive log: ## PROMPT #N — desc\n**Status:** …\n**Date:** …\n**Commit:** …
function parseArchiveLog(text, cutoff) {
  const entries = [];
  const blocks = text.split(/\n---\n/);
  for (const block of blocks) {
    const numM = block.match(/^##\s+PROMPT\s+#(\d+(?:[a-z]+)?(?:~\d+)?)/im);
    if (!numM) continue;
    const number = numM[1].trim();
    const statusM = block.match(/\*\*Status:\*\*\s*([✅❌⚠️❓][^\n]*)/m);
    const dateM = block.match(/\*\*Date:\*\*\s*([^\n]+)/m);
    const commitM = block.match(/\*\*Commit:\*\*\s*([0-9a-f]{4,64}|none)/im);
    const date = (dateM?.[1] || '').trim();
    const entryMs = date ? new Date(date).getTime() : NaN;
    if (!Number.isFinite(entryMs) || entryMs < cutoff) continue;
    const statusRaw = (statusM?.[1] || '').trim();
    const status = /✅/.test(statusRaw) ? 'shipped'
      : /❌/.test(statusRaw) ? 'failed'
      : /⚠️/.test(statusRaw) ? 'partial'
      : /❓/.test(statusRaw) ? 'partial'
      : 'unknown';
    const commit = (commitM?.[1] || '').trim();
    entries.push({ number, status, commit, date, entryMs });
  }
  return entries;
}

// Read entries from both logs; deduplicate by (number:status) keeping earliest.
function readEntries(projectPath, cutoff) {
  const seen = new Map(); // key → entry (keep first seen)
  const pairs = [
    [join(projectPath, 'COMPLETION_LOG.md'), parseCompactLog],
    [join(projectPath, 'COMPLETION_LOG.archive.md'), parseArchiveLog],
  ];
  for (const [path, parser] of pairs) {
    if (!existsSync(path)) continue;
    try {
      for (const e of parser(readFileSync(path, 'utf8'), cutoff)) {
        const key = `${e.number}:${e.status}`;
        if (!seen.has(key)) seen.set(key, e);
      }
    } catch { /* skip unreadable */ }
  }
  return [...seen.values()];
}

// ─── Git helpers (READ-ONLY) ─────────────────────────────────────────────────

// Returns true if hash exists in repo, false if absent, null if hash is invalid.
async function commitExists(projectPath, hash, runGit = runGitInWorker) {
  if (!hash || hash === 'none' || !/^[0-9a-f]{4,64}$/i.test(hash)) return null;
  try {
    const result = await runGit(projectPath, ['cat-file', '-e', `${hash}^{commit}`], {
      timeout: 8_000,
      label: 'verdict-integrity-commit-exists',
      discardStdout: true,
      discardStderr: true,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

// Returns non-chore commits tagged with promptNumber within ±2 days of entryDate.
async function findTaggedNonChoreCommits(projectPath, promptNumber, entryDate, runGit = runGitInWorker) {
  const center = new Date(entryDate).getTime();
  if (!Number.isFinite(center)) return [];
  const after = new Date(center - 2 * 86400_000).toISOString();
  const before = new Date(center + 2 * 86400_000).toISOString();
  const tagRe = promptTagRegex(promptNumber);
  if (!tagRe) return [];
  try {
    const result = await runGit(projectPath, [
      'log',
      '--all',
      '--format=%H\x1f%s\x1f%aI',
      `--after=${after}`,
      `--before=${before}`,
    ], {
      encoding: 'utf8',
      timeout: 20_000,
      label: 'verdict-integrity-tagged-commits',
      discardStderr: true,
    });
    if (result.status !== 0) return [];
    return String(result.stdout || '').split('\n')
      .filter(Boolean)
      .map(line => {
        const sep = line.indexOf('\x1f');
        const sep2 = line.indexOf('\x1f', sep + 1);
        return {
          hash: line.slice(0, sep).trim(),
          subject: line.slice(sep + 1, sep2).trim(),
          date: line.slice(sep2 + 1).trim(),
        };
      })
      .filter(c => c.hash && c.subject && !isChoreSubject(c.subject) && tagRe.test(c.subject));
  } catch {
    return [];
  }
}

// ─── Config ──────────────────────────────────────────────────────────────────

function loadConfig() {
  try {
    return JSON.parse(readFileSync(join(ORBIT_DIR, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

function resolveHistoricalCutoff(value) {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) {
    throw new Error(`Invalid verdict-integrity historical cutoff: ${value}`);
  }
  return {
    timestamp,
    iso: new Date(timestamp).toISOString(),
  };
}

// ─── Output writers ──────────────────────────────────────────────────────────

export function writeVerdictStatusJson(status) {
  try {
    writeFileSync(
      join(ORBIT_DIR, 'verdict-integrity-status.json'),
      JSON.stringify(status, null, 2),
      'utf8',
    );
  } catch { /* best-effort */ }
}

export function readVerdictStatusJson() {
  try {
    return JSON.parse(readFileSync(join(ORBIT_DIR, 'verdict-integrity-status.json'), 'utf8'));
  } catch {
    return null;
  }
}

function writeReport(lines) {
  const auditDir = join(ORBIT_PROJECT_DIR, 'context', 'audits');
  try { mkdirSync(auditDir, { recursive: true }); } catch { /* exists */ }
  const reportPath = join(auditDir, 'verdict-integrity-latest.md');
  try {
    writeFileSync(reportPath, lines.join('\n'), 'utf8');
    return reportPath;
  } catch (e) {
    process.stderr.write(`[verdict-integrity] could not write report: ${e.message}\n`);
    return null;
  }
}

// ─── Core scan logic (also exported for the scheduler) ───────────────────────

export async function runScan({
  windowDays = DEFAULT_WINDOW_DAYS,
  silent = false,
  runGit = runGitInWorker,
  configOverride = null,
  writeOutputs = true,
  nodeId,
  historicalCutoff: historicalCutoffOverride,
} = {}) {
  const goldenFixtures = runCompletionAuthorityGoldenFixtures();
  const commitEvidenceFixtures = runCommitEvidenceRecordGoldenFixtures();
  const config = configOverride || loadConfig();
  const projects = config.projects || {};
  const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
  const cutoff = Date.now() - windowDays * 86400_000;
  const configuredHistoricalCutoff = historicalCutoffOverride
    ?? config.verdictIntegrity?.historicalCutoff
    ?? config.settings?.verdictIntegrity?.historicalCutoff
    ?? DEFAULT_HISTORICAL_CUTOFF;
  const historicalCutoff = resolveHistoricalCutoff(configuredHistoricalCutoff);
  const now = new Date().toISOString();

  const allFalseFails = [];
  const allGhosts = [];
  const allHistoricalGhosts = [];
  const allUnclaimedGitNumbers = [];
  const allNumberingJumps = [];
  let totalSkipped = 0;

  for (const [slug, project] of Object.entries(ownedProjects)) {
    const projectPath = project?.path;
    if (!projectPath || !existsSync(projectPath)) continue;

    const entries = readEntries(projectPath, cutoff);
    allNumberingJumps.push(...detectNumberingJumps(entries, {
      project: slug,
      suppressedRanges: project?.suppressedNumberRanges || [],
    }));
    const falseFails = [];
    const ghosts = [];
    const historicalGhosts = [];

    // Group entries by canonical prompt number to check if any entry is shipped and has a valid commit in the repo.
    const resolvedCanonicalNumbers = new Set();
    for (const entry of entries) {
      if (entry.status === 'shipped') {
        const exists = await commitExists(projectPath, entry.commit, runGit);
        if (exists === true) {
          resolvedCanonicalNumbers.add(canonicalPromptTagLabel(entry.number));
        }
      }
    }

    for (const entry of entries) {
      const canonicalNum = canonicalPromptTagLabel(entry.number);
      if (resolvedCanonicalNumbers.has(canonicalNum)) {
        if (entry.status !== 'shipped' || await commitExists(projectPath, entry.commit, runGit) !== true) {
          totalSkipped++;
        }
        continue;
      }
      if (entry.status === 'shipped') {
        // GHOST: commit hash in the shipped entry must actually exist in repo
        const exists = await commitExists(projectPath, entry.commit, runGit);
        if (exists === false) {
          const finding = { project: slug, projectPath, ...entry };
          if (entry.entryMs < historicalCutoff.timestamp) historicalGhosts.push(finding);
          else ghosts.push(finding);
        }
      } else if (entry.status === 'failed' || entry.status === 'partial') {
        // FALSE-FAIL: look for real tagged non-chore commits within ±2 days
        const tagged = await findTaggedNonChoreCommits(projectPath, entry.number, entry.date, runGit);
        if (tagged.length > 0) {
          falseFails.push({ project: slug, projectPath, ...entry, taggedCommits: tagged });
        }
      }
    }

    if (!silent) {
      process.stdout.write(
        `  [${slug}] entries=${entries.length} false-fails=${falseFails.length} ghosts=${ghosts.length} historical-ghosts=${historicalGhosts.length}\n`,
      );
    }

    allFalseFails.push(...falseFails);
    allGhosts.push(...ghosts);
    allHistoricalGhosts.push(...historicalGhosts);
  }

  // ─── Status-Desync Check (Check 3) — #4766 ─────────────────────────────────
  // A queue row can contradict ITSELF: status column says failed/partial while
  // its own persisted terminal reason says SHIPPED (Orbit #4765/q8476), or the
  // inverse. The markdown checks above can't see this — it lives in the DB.
  const allStatusDesyncs = [];
  const dbPath = join(ORBIT_DIR, 'queue.db');
  if (existsSync(dbPath)) {
    try {
      const { db, close } = await _openQueueDbReadonly(dbPath);
      const dbRows = db.prepare(`
        SELECT id, project, prompt_number, status, completed_at, terminal_reason
        FROM prompts
        WHERE completed_at IS NOT NULL
      `).all();
      const hasLedger = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignments'").get();
      const claimsByProject = new Map();
      if (hasLedger) {
        for (const claim of db.prepare(`SELECT project, assigned_number, canonical_number FROM prompt_number_assignments WHERE state != 'orphaned'`).all()) {
          const claims = claimsByProject.get(claim.project) || new Set();
          claims.add(String(claim.canonical_number ?? claim.assigned_number));
          claimsByProject.set(claim.project, claims);
        }
      }
      close(db);

      // A tagged ship with no allocator claim is not normal history: surface it
      // to Needs You.  This is read-only and deliberately leaves old commits
      // untouched; the pre-push gate prevents new cases.
      if (hasLedger) for (const [slug, project] of Object.entries(ownedProjects)) {
        const projectPath = project?.path;
        if (!projectPath || !existsSync(projectPath)) continue;
        try {
          const result = await runGit(projectPath, ['log', '--all', '--format=%H\\x1f%s'], { encoding: 'utf8', timeout: 20_000, label: 'verdict-integrity-unclaimed-prompt-tags', discardStderr: true });
          const claims = claimsByProject.get(slug) || new Set();
          for (const line of String(result.stdout || '').split('\n')) {
            const [hash, subject] = line.split('\x1f');
            const match = String(subject || '').match(/^\s*\[[^\]]+\]\s+Prompt\s+#(\d+)(?!\d)/i);
            if (hash && match && !claims.has(match[1])) allUnclaimedGitNumbers.push({ project: slug, promptNumber: match[1], queueRowId: null, commit: hash, reason: `Git commit ${hash.slice(0, 8)} uses Prompt #${match[1]} but the allocator ledger has no matching claim.` });
          }
        } catch { /* scanner remains advisory when a repository is unavailable */ }
      }

      for (const row of dbRows) {
        const time = new Date(row.completed_at).getTime();
        if (!Number.isFinite(time) || time < cutoff) continue;

        let terminalReason = null;
        if (row.terminal_reason) {
          try { terminalReason = JSON.parse(row.terminal_reason); } catch { /* invalid JSON */ }
        }

        const status = row.status;
        const trState = terminalReason?.state;
        const trCommit = terminalReason?.evidence?.commit || null;

        // Non-failure terminal-reason states: a failure status against ANY of
        // these is a self-contradiction (q8476/#4765 sat at failed +
        // COMPLETED_UNVERIFIED; the SHIPPED variant is the same class).
        const NON_FAILURE_TR = new Set(['SHIPPED', 'COMPLETED_UNVERIFIED', 'DONE', 'DEPLOYED']);
        const isTerminalError = (status === 'failed' || status === 'partial');
        if (isTerminalError && NON_FAILURE_TR.has(trState)) {
          allStatusDesyncs.push({
            project: row.project,
            promptNumber: row.prompt_number,
            queueRowId: row.id,
            status,
            terminalReasonState: trState,
            terminalReasonCommit: trCommit,
          });
        }

        const isCompleted = (status === 'completed');
        const isFailedTrState = (trState === 'FAILED' || trState === 'WORK_NOT_COMMITTED');
        if (isCompleted && isFailedTrState && (!trCommit || trCommit === 'none')) {
          allStatusDesyncs.push({
            project: row.project,
            promptNumber: row.prompt_number,
            queueRowId: row.id,
            status,
            terminalReasonState: trState,
            terminalReasonCommit: trCommit,
          });
        }
      }
    } catch (e) {
      if (!silent) {
        process.stderr.write(`[verdict-integrity] DB scan error: ${e.message}\n`);
      }
    }
  }

  const totalDisagreements = allFalseFails.length + allGhosts.length + allStatusDesyncs.length
    + allUnclaimedGitNumbers.length + allNumberingJumps.length;

  if (!silent) {
    process.stdout.write(
      `\nVerdict integrity scan: ${allFalseFails.length} false-fail(s), ${allGhosts.length} live ghost(s), ${allHistoricalGhosts.length} historical ghost(s), ${allStatusDesyncs.length} status-desync(s), ${allUnclaimedGitNumbers.length} unclaimed git prompt number(s), ${allNumberingJumps.length} numbering jump(s) — ${totalDisagreements} live total\n`,
    );
  }

  // Build report
  const reportLines = [
    '# Verdict Integrity Report',
    `**Generated:** ${now}`,
    `**Window:** Last ${windowDays} days`,
    `**Historical ghost cutoff:** Before ${historicalCutoff.iso}`,
    `**Total disagreements:** ${totalDisagreements} (${allFalseFails.length} false-fail(s), ${allGhosts.length} ghost(s), ${allStatusDesyncs.length} status-desync(s))`,
    '',
  ];

  if (totalDisagreements === 0) {
    reportLines.push(
      'No live verdict–git disagreements found in the scan window. All live checked entries are consistent.',
    );
  } else {
    if (allFalseFails.length > 0) {
      reportLines.push(
        '## False-Fails',
        'Entries marked ❌ Failed or ⚠️ Partial where a real tagged non-chore commit was found within ±2 days.',
        '',
      );
      for (const f of allFalseFails) {
        reportLines.push(
          `### ${f.project} #${f.number} (${f.date.slice(0, 10)})`,
          `- Entry status: **${f.status}** | Recorded commit: \`${f.commit}\``,
          '- Tagged commits found:',
          ...f.taggedCommits.map(c => `  - \`${c.hash.slice(0, 8)}\` ${c.subject}`),
          '',
        );
      }
    }
    if (allGhosts.length > 0) {
      reportLines.push(
        '## Ghosts',
        'Entries marked ✅ Shipped whose recorded commit hash does not exist in the repo.',
        '',
      );
      for (const g of allGhosts) {
        reportLines.push(
          `### ${g.project} #${g.number} (${g.date.slice(0, 10)})`,
          `- Missing commit: \`${g.commit}\``,
          '',
        );
      }
    }
    if (allStatusDesyncs.length > 0) {
      reportLines.push(
        '## Status-Desyncs',
        'Rows whose legacy status column contradicts their own persisted terminal reason state.',
        '',
      );
      for (const d of allStatusDesyncs) {
        reportLines.push(
          `### ${d.project} #${d.promptNumber || '?'} (Row ID: ${d.queueRowId})`,
          `- Status column: **${d.status}**`,
          `- Terminal reason state: **${d.terminalReasonState}**`,
          `- Terminal reason commit: \`${d.terminalReasonCommit || 'none'}\``,
          '',
        );
      }
    }
    if (allUnclaimedGitNumbers.length > 0) {
      reportLines.push('## Unclaimed Git Prompt Numbers', 'Git prompt tags with no allocator-ledger claim. These require an out-of-band claim or queue attribution review.', '');
      for (const finding of allUnclaimedGitNumbers) reportLines.push(`### ${finding.project} #${finding.promptNumber}`, `- Commit: \`${finding.commit}\``, '');
    }
    if (allNumberingJumps.length > 0) {
      reportLines.push('## Prompt Numbering Jumps', 'Large prompt-number jumps are recorded for operator review; numbering remains available.', '');
      for (const jump of allNumberingJumps) reportLines.push(`- ${jump.warning}`, '');
    }
  }

  if (allHistoricalGhosts.length > 0) {
    reportLines.push(
      `## Historical — Unrepairable Ghosts (${allHistoricalGhosts.length})`,
      HISTORICAL_GHOST_REASON,
      '',
    );
    for (const g of allHistoricalGhosts) {
      reportLines.push(
        `### ${g.project} #${g.number} (${g.date.slice(0, 10)})`,
        `- Missing commit: \`${g.commit}\``,
        '',
      );
    }
  }

  reportLines.push(
    `${totalSkipped} stale superseded entries skipped (number resolved by a later shipped entry).`
  );
  if (skippedProjects.length) {
    reportLines.push('', '## Projects skipped for non-ownership', ...skippedProjects.map(project => (
      `- ${project.project}: lease held by ${project.holderNodeId} (${project.leaseState || 'state unknown'})`
    )));
  }

  const reportPath = writeOutputs ? writeReport(reportLines) : null;

  const status = {
    scannedAt: now,
    windowDays,
    historicalGhostCutoff: historicalCutoff.iso,
    totalDisagreements,
    falseFails: allFalseFails.length,
    ghosts: allGhosts.length,
    historicalGhosts: allHistoricalGhosts.length,
    statusDesyncs: allStatusDesyncs.length,
    unclaimedGitPromptNumbers: allUnclaimedGitNumbers.length,
    numberingJumps: allNumberingJumps.length,
    projectCount: Object.keys(ownedProjects).length,
    skippedProjects,
    goldenFixtures,
    commitEvidenceFixtures,
    reportPath: reportPath || null,
    findings: {
      falseFails: allFalseFails,
      ghosts: allGhosts,
      historicalGhosts: allHistoricalGhosts,
      statusDesyncs: allStatusDesyncs,
      unclaimedGitPromptNumbers: allUnclaimedGitNumbers,
      numberingJumps: allNumberingJumps,
    },
  };
  if (writeOutputs) writeVerdictStatusJson(status);

  return status;
}

// ─── CLI entry point ─────────────────────────────────────────────────────────

const isCli = resolve(process.argv[1] || '') === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const daysArg = process.argv.indexOf('--days');
  const windowDays = daysArg >= 0 ? Number(process.argv[daysArg + 1]) || DEFAULT_WINDOW_DAYS : DEFAULT_WINDOW_DAYS;
  const historicalCutoffArg = process.argv.indexOf('--historical-cutoff');
  const historicalCutoff = historicalCutoffArg >= 0 ? process.argv[historicalCutoffArg + 1] : undefined;
  const heal = process.argv.includes('--heal');
  process.stdout.write(`Verdict integrity scan (last ${windowDays} days; historical before configured cutoff):\n`);
  runScan({ windowDays, historicalCutoff }).then(async status => {
    if (heal) {
      const queue = await import('../src/queue.js');
      const { healVerdictSplit } = await import('../src/verdict-heal.js');
      const { reconcileScheduledVerdictIntegrity } = await import('../src/verdict-integrity-healer.js');
      const { reconcileCanonicalContainment } = await import('../src/canonical-containment-reconciler.js');
      await queue.initQueue();
      const { recordPromptNumberDisagreementWithDb } = await import('../src/prompt-number-disagreement-alert.js');
      for (const jump of status.findings.numberingJumps || []) {
        recordPromptNumberDisagreementWithDb(queue.getDb(), {
          project: jump.project,
          incoming: jump.fromNumber,
          kept: jump.toNumber,
          source: 'verdict-integrity-numbering-jump',
        });
      }
      const verdictHealDryRun = healVerdictSplit({
        db: queue.getDb(),
        dryRun: true,
        normalizeVerdict: queue.normalizeLegacyVerdict,
        projectPathResolver: slug => loadConfig().projects?.[slug]?.path || null,
      });
      status.verdictHeal = {
        mode: 'dry-run',
        candidateCount: verdictHealDryRun.candidates.length,
        provenCount: verdictHealDryRun.candidates.length - verdictHealDryRun.unresolved.length,
        unresolvedCount: verdictHealDryRun.unresolved.length,
        zeroCandidateAlert: verdictHealDryRun.candidates.length === 0,
        classCounts: verdictHealDryRun.classCounts,
        samples: verdictHealDryRun.samples.map(row => ({
          queueRowId: row.id,
          project: row.project,
          promptNumber: row.prompt_number,
          contradictionClass: row.contradictionClass,
          proposedVerdict: row.resolution?.verdict || null,
          evidence: row.resolution?.evidence || null,
        })),
      };
      process.stderr.write(
        `[verdict-integrity] verdict-heal dry-run candidates=${status.verdictHeal.candidateCount} class_counts=${JSON.stringify(status.verdictHeal.classCounts)} unresolved=${status.verdictHeal.unresolvedCount}\n`,
      );
      const reconciliation = await reconcileScheduledVerdictIntegrity({
        db: queue.getDb(),
        setVerdict: queue.setVerdict,
        findings: status.findings,
        projectPathResolver: slug => loadConfig().projects?.[slug]?.path || null,
        logger: message => process.stderr.write(`${message}\n`),
      });
      status.reconciliation = {
        healedCount: reconciliation.healedCount,
        unresolvedCount: reconciliation.unresolvedCount,
        healed: reconciliation.healed,
      };
      status.canonicalContainment = await reconcileCanonicalContainment({
        db: queue.getDb(),
        projects: loadConfig().projects || {},
        runGit: runGitInWorker,
        log: message => process.stderr.write(`${message}\n`),
      });
      process.stderr.write(
        `[canonical-containment] scanned=${status.canonicalContainment.scanned} contained=${status.canonicalContainment.contained} not_contained=${status.canonicalContainment.notContained} diagnostics=${status.canonicalContainment.diagnostics}\n`,
      );
      const zeroCandidateFindings = status.verdictHeal.zeroCandidateAlert ? [{
        kind: 'verdict_healer_zero_candidates',
        project: 'orbit',
        promptNumber: null,
        queueRowId: null,
        reason: 'The scheduled verdict split healer reported zero candidates. Orbit treats zero as an integrity alert, not proof that healing is healthy.',
      }] : [];
      status.needsYouFindings = [
        ...zeroCandidateFindings,
        ...verdictHealDryRun.unresolved,
        ...reconciliation.unresolved,
        ...status.findings.unclaimedGitPromptNumbers.map(finding => ({ ...finding, kind: 'unclaimed_git_prompt_number' })),
      ];
      writeVerdictStatusJson(status);
    }
    process.exitCode = status.totalDisagreements > 0 ? 0 : 0; // non-zero disagreements are informational only
  }).catch(err => {
    process.stderr.write(`[verdict-integrity] scan failed: ${err.message}\n`);
    process.exitCode = 1;
  });
}
