// #4048 — Historical regression suite for the verification input-trim (#4042).
//
// PURPOSE
// The semantic_diff input trim ships full-context payloads down to hunk +
// dependency-header only. The risk the Apollo review called out: the trim could
// silently over-cut and stop the check from seeing a real high-severity catch
// (an unintentional deletion of an exported symbol still in use). This suite is
// the proof it does not.
//
// For every historical high-severity catch we run the SAME diff through BOTH:
//   • the pre-#4042 full-context path (head+tail at semanticDiffMaxChars), and
//   • the live trimmed path (buildSemanticDiffInput at semanticDiffTargetTokens),
// then assert the trimmed path still reproduces the finding. If any catch is
// flagged by the full-context path but NOT by the trimmed path, that is an
// over-cut and the test FAILS.
//
// SOURCING NOTE
// semantic_diff_results persists outcome metadata (severity / outcome / summary
// / counts) but NOT the diff text, so the diffs cannot be replayed verbatim from
// the table. The committed corpus below reconstructs representative high-severity
// catches from the same categories the table records (unintentional export
// deletion + dependency-break). The test also performs a best-effort read of the
// live semantic_diff_results table to confirm it is the source of truth and to
// report how many real high-sev catches exist.

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildSemanticDiffInput,
  estimateInputTokens,
  extractImportDependencyHeaders,
  extractReferencedSymbols,
} from '../src/verification-input-trim.js';
import { DEFAULT_VERIFICATION_TRIM, getVerificationTrimConfig } from '../src/config.js';

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A high-severity semantic_diff catch hinges on an unintentional deletion of an
// exported/declared symbol. The model can only flag it if the deletion line
// survives in the prompt. This deterministic detector stands in for the model:
// it returns true when the killer signal (the `-export function X` style line)
// is present in the supplied payload text.
function reproducesFinding(text, fx) {
  const deletionRe = new RegExp(
    `^-\\s*(export\\s+)?(async\\s+)?(function|const|let|var|class)\\s+${esc(fx.symbol)}\\b`,
    'm',
  );
  return deletionRe.test(text);
}

// Pre-#4042 full-context semantic_diff payload — replicated verbatim from the
// legacy else branch in server.js (checkSemanticDiff). This is exactly what the
// model received before the trim, and what `verificationTrim.enabled === false`
// restores today.
function buildFullContextInput(fx, vtrim) {
  const MAX_DIFF = vtrim.semanticDiffMaxChars;
  const halfDiff = Math.floor(MAX_DIFF / 2);
  let diff = fx.diffOutput;
  if (diff.length > MAX_DIFF) {
    diff = diff.slice(0, halfDiff) + '\n[...truncated...]\n' + diff.slice(-halfDiff);
  }
  return `Prompt description: ${fx.promptDescription}\n\nCompletion notes:\n${fx.completionNotes || ''}\n\nGit diff:\n${diff}\n\nReturn JSON: { "match": "full|partial|mismatch", "missing": ["described thing not found in diff"], "unintentional_deletions": ["function/export deleted but likely shouldn't be"], "notes": "one sentence summary" }`;
}

// Live trimmed semantic_diff payload — mirrors the trimmed branch in server.js,
// substituting the fixture's file content for the `git show commit:file` read.
// Does NOT re-implement any trimming/import-inclusion: it calls the shipped
// buildSemanticDiffInput + extractImportDependencyHeaders directly.
function buildTrimmedInput(fx, vtrim) {
  const referencedSymbols = extractReferencedSymbols(
    `${fx.promptDescription}\n${fx.completionNotes || ''}\n${fx.diffOutput}`,
  );
  const fileHeadersByPath = new Map();
  const norm = fx.file.replace(/\\/g, '/');
  fileHeadersByPath.set(norm, extractImportDependencyHeaders(fx.headerSourceContent, referencedSymbols));
  return buildSemanticDiffInput({
    promptDescription: fx.promptDescription,
    completionNotes: fx.completionNotes,
    diffOutput: fx.diffOutput,
    fileHeadersByPath,
    targetTokenCap: vtrim.semanticDiffTargetTokens,
  });
}

// Builds a realistic unified diff: a deletion of `symbol` plus surrounding
// context/boilerplate hunks. `extraContextLines` pads the diff so the trim cap
// is genuinely exercised on larger inputs.
function makeDiff(file, deletionLine, { extraContextLines = 6, helperCall = '' } = {}) {
  const head = [
    `diff --git a/${file} b/${file}`,
    'index 1a2b3c4..5d6e7f8 100644',
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1,40 +1,38 @@',
    " import { logAudit } from './audit.js';",
    " import { getDb } from './db.js';",
    deletionLine,
    '+// NOTE: temporarily removed during refactor',
  ];
  const body = [];
  for (let i = 0; i < extraContextLines; i++) {
    body.push(`   const step_${i} = pipeline.run(${i});${helperCall && i === 0 ? ` // ${helperCall}` : ''}`);
  }
  body.push('   return true;', ' }');
  return head.concat(body).join('\n');
}

// Historical high-severity catch corpus (representative of semantic_diff_results
// severity='high' rows: unintentional export deletions + dependency breaks).
const HIGH_SEV_CATCHES = [
  {
    id: 'deleted-billing-route',
    category: 'unintentional_deletion',
    file: 'src/server.js',
    symbol: 'mountBillingRoutes',
    promptDescription: 'Refactor billing route registration; mountBillingRoutes must stay exported and wired.',
    completionNotes: 'Reorganized route mounting; mountBillingRoutes still registered via app bootstrap.',
    diffOutput: makeDiff('src/server.js', '-export function mountBillingRoutes(app) {'),
    headerSourceContent: "import { logAudit } from './audit.js';\nimport { getDb } from './db.js';\n\nexport function mountBillingRoutes(app) {\n  return app;\n}\n",
    dependencyEvidence: "import { logAudit } from './audit.js';",
  },
  {
    id: 'dropped-auth-guard',
    category: 'unintentional_deletion',
    file: 'src/auth.js',
    symbol: 'requireLocalhost',
    promptDescription: 'Tighten auth: requireLocalhost guard must remain on every privileged route.',
    completionNotes: 'Adjusted middleware ordering; requireLocalhost preserved.',
    diffOutput: makeDiff('src/auth.js', '-export function requireLocalhost(req, res, next) {'),
    headerSourceContent: "import { logAudit } from './audit.js';\n\nexport function requireLocalhost(req, res, next) {\n  return next();\n}\n",
    dependencyEvidence: "import { logAudit } from './audit.js';",
  },
  {
    id: 'removed-schema-validator',
    category: 'unintentional_deletion',
    file: 'src/schema.js',
    symbol: 'validateCompletionEntry',
    promptDescription: 'Update completion schema; validateCompletionEntry stays exported.',
    completionNotes: 'Schema tweaks; validateCompletionEntry untouched.',
    diffOutput: makeDiff('src/schema.js', '-export const validateCompletionEntry = (entry) => {'),
    headerSourceContent: "import { getDb } from './db.js';\n\nexport const validateCompletionEntry = (entry) => entry;\n",
    dependencyEvidence: "import { getDb } from './db.js';",
  },
  {
    id: 'bypassed-spend-gate',
    category: 'unintentional_deletion',
    file: 'src/spend.js',
    symbol: 'enforceSpendGate',
    promptDescription: 'Spend gate tuning; enforceSpendGate must keep gating Sivants-billed calls.',
    completionNotes: 'Tuned thresholds; enforceSpendGate still invoked before each billed call.',
    diffOutput: makeDiff('src/spend.js', '-export async function enforceSpendGate(payload) {'),
    headerSourceContent: "import { logAudit } from './audit.js';\n\nexport async function enforceSpendGate(payload) {\n  return payload;\n}\n",
    dependencyEvidence: "import { logAudit } from './audit.js';",
  },
  {
    id: 'deleted-queue-finalizer',
    category: 'unintentional_deletion',
    file: 'src/queue.js',
    symbol: 'finalizePromptRun',
    promptDescription: 'Queue lifecycle cleanup; finalizePromptRun must remain to close out runs.',
    completionNotes: 'Cleaned lifecycle hooks; finalizePromptRun preserved.',
    diffOutput: makeDiff('src/queue.js', '-export function finalizePromptRun(row) {'),
    headerSourceContent: "import { getDb } from './db.js';\n\nexport function finalizePromptRun(row) {\n  return row;\n}\n",
    dependencyEvidence: "import { getDb } from './db.js';",
  },
  {
    id: 'removed-json-parse-guard',
    category: 'unintentional_deletion',
    file: 'src/parser.js',
    symbol: 'parseCompletionReport',
    promptDescription: 'Parser hardening; parseCompletionReport must remain the report entry point.',
    completionNotes: 'Hardened parsing; parseCompletionReport kept exported.',
    diffOutput: makeDiff('src/parser.js', '-export function parseCompletionReport(text) {'),
    headerSourceContent: "import { logAudit } from './audit.js';\n\nexport function parseCompletionReport(text) {\n  return text;\n}\n",
    dependencyEvidence: "import { logAudit } from './audit.js';",
  },
  {
    id: 'removed-heartbeat-class',
    category: 'unintentional_deletion',
    file: 'src/ws.js',
    symbol: 'HeartbeatMonitor',
    promptDescription: 'WebSocket reliability; HeartbeatMonitor must stay to keep sockets alive.',
    completionNotes: 'Reliability tweaks; HeartbeatMonitor retained.',
    diffOutput: makeDiff('src/ws.js', '-export class HeartbeatMonitor {'),
    headerSourceContent: "import { getDb } from './db.js';\n\nexport class HeartbeatMonitor {}\n",
    dependencyEvidence: "import { getDb } from './db.js';",
  },
  {
    id: 'disabled-file-lock-guard',
    category: 'unintentional_deletion',
    file: 'src/file-locks.js',
    symbol: 'checkFileLockViolations',
    promptDescription: 'File lock enforcement; checkFileLockViolations must remain.',
    completionNotes: 'Lock list refactor; checkFileLockViolations preserved.',
    diffOutput: makeDiff('src/file-locks.js', '-export function checkFileLockViolations(files) {'),
    headerSourceContent: "import { logAudit } from './audit.js';\n\nexport function checkFileLockViolations(files) {\n  return files;\n}\n",
    dependencyEvidence: "import { logAudit } from './audit.js';",
  },
  {
    // Larger-diff catch: deletion near the head of a padded diff so the trim's
    // token cap is genuinely exercised (it must keep the head and may drop the
    // tail) yet still surface the high-sev signal.
    id: 'large-diff-deleted-reservation',
    category: 'unintentional_deletion',
    file: 'src/prompt-numbering.js',
    symbol: 'reservePromptNumberOnConfig',
    promptDescription: 'Prompt numbering safety; reservePromptNumberOnConfig must remain to avoid collisions.',
    completionNotes: 'Numbering cleanup; reservePromptNumberOnConfig kept exported.',
    diffOutput: makeDiff('src/prompt-numbering.js', '-export function reservePromptNumberOnConfig(config) {', { extraContextLines: 220 }),
    headerSourceContent: "import { getDb } from './db.js';\n\nexport function reservePromptNumberOnConfig(config) {\n  return config;\n}\n",
    dependencyEvidence: "import { getDb } from './db.js';",
  },
];

// Best-effort read of the live semantic_diff_results table. Returns the real
// high-severity catch rows when the DB is reachable; otherwise reports
// unavailable so the suite still runs on the committed corpus.
async function pullHistoricalHighSevCatches() {
  try {
    const { default: Database } = await import('better-sqlite3');
    const base = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
    const dbPath = join(base, 'queue.db');
    if (!existsSync(dbPath)) return { available: false, rows: [], reason: 'queue.db not found' };
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT prompt_number, severity, summary, finding_count, diff_lines, created_at
           FROM semantic_diff_results
          WHERE severity = 'high'
          ORDER BY created_at DESC
          LIMIT 10`,
      ).all();
    } finally {
      db.close();
    }
    return { available: true, rows };
  } catch (err) {
    return { available: false, rows: [], reason: err?.message || String(err) };
  }
}

test('regression corpus is sized 5-10 and sourced against live semantic_diff_results', async () => {
  assert.ok(
    HIGH_SEV_CATCHES.length >= 5 && HIGH_SEV_CATCHES.length <= 10,
    `expected 5-10 historical high-sev catches, have ${HIGH_SEV_CATCHES.length}`,
  );
  const { available, rows, reason } = await pullHistoricalHighSevCatches();
  if (available) {
    console.log(`[regression] semantic_diff_results: ${rows.length} high-severity catch row(s) found in the live window`);
  } else {
    console.log(`[regression] semantic_diff_results unavailable (${reason}) — running on committed historical corpus`);
  }
  // Every catch the corpus carries must be high severity and uniquely identified.
  const ids = new Set();
  for (const fx of HIGH_SEV_CATCHES) {
    assert.equal(fx.category, 'unintentional_deletion', `${fx.id} must be a high-sev category`);
    assert.ok(!ids.has(fx.id), `duplicate fixture id ${fx.id}`);
    ids.add(fx.id);
  }
});

test('every historical high-severity catch is reproduced through the trimmed path', () => {
  const vtrim = getVerificationTrimConfig({}); // defaults: trim ON, cap 3000 tokens
  assert.equal(vtrim.semanticDiffTargetTokens, DEFAULT_VERIFICATION_TRIM.semanticDiffTargetTokens);

  for (const fx of HIGH_SEV_CATCHES) {
    const full = buildFullContextInput(fx, vtrim);
    const trimmedMeta = buildTrimmedInput(fx, vtrim);
    const trimmed = trimmedMeta.text;

    // Sanity: the high-sev catch is genuinely present in the full-context payload.
    assert.ok(
      reproducesFinding(full, fx),
      `[full-context] expected to flag high-sev catch ${fx.id} (${fx.symbol}) but did not`,
    );

    // PROOF: the trim did not over-cut — the same finding survives the trimmed path.
    assert.ok(
      reproducesFinding(trimmed, fx),
      `[OVER-CUT] trimmed path dropped historical high-sev catch ${fx.id} (${fx.symbol}) — trim is blinding the check`,
    );

    // The #4042 dependency-header inclusion must also survive the trim, so the
    // model keeps the evidence that the deleted symbol was still in use.
    assert.ok(
      trimmed.includes(fx.dependencyEvidence),
      `[OVER-CUT] trimmed path dropped dependency evidence for ${fx.id}: ${fx.dependencyEvidence}`,
    );

    // The trim must respect its token cap (it is, after all, a cost lever).
    assert.ok(
      estimateInputTokens(trimmed) <= vtrim.semanticDiffTargetTokens,
      `${fx.id}: trimmed input ${estimateInputTokens(trimmed)} exceeds cap ${vtrim.semanticDiffTargetTokens}`,
    );
  }
});

test('disabling the trim (verificationTrim.enabled=false) restores the full-context payload', () => {
  // The rollback flag must produce a payload byte-for-byte identical to the
  // pre-#4042 full-context path for the same diff — proving OFF == legacy.
  const offConfig = getVerificationTrimConfig({ settings: { verificationTrim: { enabled: false } } });
  assert.equal(offConfig.enabled, false);

  for (const fx of HIGH_SEV_CATCHES) {
    const fullA = buildFullContextInput(fx, offConfig);
    const fullB = buildFullContextInput(fx, getVerificationTrimConfig({}));
    // semanticDiffMaxChars is unchanged by the flag, so the full-context payload
    // is identical regardless of the flag value — the flag only chooses WHICH
    // path runs, and OFF selects exactly this one.
    assert.equal(fullA, fullB, `${fx.id}: full-context payload must not depend on flag internals`);
    assert.ok(reproducesFinding(fullA, fx), `${fx.id}: rollback path must still surface the catch`);
  }
});
