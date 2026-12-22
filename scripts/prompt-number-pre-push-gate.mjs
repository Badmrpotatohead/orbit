#!/usr/bin/env node
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  boundCommitPairsForPromptNumberPush,
  listPushedCommits,
  promptTagFromPushSubject,
  UnknownRemoteRevisionError,
  validatePromptNumberPush,
} from '../src/prompt-number-push-gate.js';
import {
  canonicalPatchPairKey,
  findPatchEquivalentCommitPairs,
} from '../src/canonical-patch-equivalence.js';
import {
  historicalPromptCommitCorrection,
  PROMPT_NUMBER_CORRECTION_LEDGER_FILE,
  validatePromptNumberCorrectionLedger,
} from '../src/prompt-number-correction-ledger.js';
import {
  buildPromptNumberLedgerProjectionWithDb,
  validatePromptNumberLedgerProjection,
} from '../src/prompt-number-ledger-projection.js';

function arg(name) { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; }
function git(args) { return String(execFileSync('git', args, { encoding: 'utf8', windowsHide: true })).trim(); }
function readRefs() { const file = arg('--refs-file'); return file && existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []; }
// True when ancestor is reachable from descendant; any Git error (an object this
// clone lacks) is false, so an unprovable ancestry never authorizes a commit.
export function gitCommitContains(repoPath, descendant, ancestor) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd: repoPath, stdio: 'ignore', windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}
function pushedCommits(refs) {
  return listPushedCommits(refs, { gitExec: git });
}

export function committedCorrectionLedgers(refs, gitExec = git) {
  const ledgers = [];
  const tips = new Set(refs.map(ref => String(ref).trim().split(/\s+/)[1])
    .filter(tip => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(tip || '') && !/^0+$/.test(tip)));
  for (const tip of tips) {
    // Read the pushed tree, not mutable working-copy files or a live DB mirror.
    if (!gitExec(['ls-tree', '--name-only', tip, '--', PROMPT_NUMBER_CORRECTION_LEDGER_FILE]).trim()) continue;
    const ledger = JSON.parse(gitExec(['show', `${tip}:${PROMPT_NUMBER_CORRECTION_LEDGER_FILE}`]));
    const validation = validatePromptNumberCorrectionLedger(ledger);
    if (!validation.valid) throw new Error(`Invalid committed prompt corrections: ${validation.errors.join('; ')}`);
    if (!ledgers.some(existing => JSON.stringify(existing) === JSON.stringify(ledger))) ledgers.push(ledger);
  }
  return ledgers;
}

/**
 * The pre-push ledger is evidence, never an Orbit database connection.  In
 * particular, opening the operator's queue.db can make a plain Node process
 * load the wrong better-sqlite3 ABI and, historically, let an imported queue
 * module initialise the live directory.  The gate opens the live database
 * read-only only for the duration of the SQLite backup, then operates on the
 * disposable copy.  The backup API takes a consistent snapshot that includes
 * committed WAL frames without leaving a read transaction on the live database
 * after the snapshot completes.
 */
export async function copyLedgerForReadOnlyGate(sourcePath, Database) {
  const source = resolve(sourcePath);
  const directory = mkdtempSync(join(tmpdir(), 'orbit-prompt-ledger-gate-'));
  const copy = join(directory, basename(source) || 'queue.db');
  const sourceDb = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await sourceDb.backup(copy);
  } finally {
    try { sourceDb.close(); } catch { /* best effort close */ }
  }
  return { directory, copy };
}

// #7926d — coordinator subtask rows carry their coordinator and subtask so the
// gate can recognise a subtask number on its own coord branch. Older ledgers
// without those columns/tables fall back to the plain row shape.
function readPromptRowsForGate(db) {
  try {
    return db.prepare(`
      SELECT p.id, p.prompt_number, p.status, p.metadata, p.coordinator_id, s.id AS subtask_id
        FROM prompts p
        LEFT JOIN subtasks s ON s.queue_entry_id = p.id
    `).all();
  } catch {
    return db.prepare('SELECT id, prompt_number, status, metadata FROM prompts').all();
  }
}

// Every prompt label the policy below can consult for these commits: the tag
// itself and, for a recorded historical renumber, its correction target.
export function promptNumbersConsultedForPush(commits = [], correctionLedgers = []) {
  const numbers = new Set();
  for (const commit of commits || []) {
    const number = promptTagFromPushSubject(typeof commit === 'string' ? commit : commit?.subject);
    if (!number) continue;
    numbers.add(number);
    const hash = String(commit?.hash ?? commit?.commitHash ?? '').trim().toLowerCase();
    for (const ledger of correctionLedgers || []) {
      const correction = historicalPromptCommitCorrection({ hash, number }, ledger);
      if (correction?.to) numbers.add(String(correction.to));
    }
  }
  return [...numbers];
}

/**
 * Producer for read-only audits (#7961): copy the ledger exactly as the gate
 * does, then write only the rows the gate would consult for the named prompt
 * numbers. Run by whoever already may read the queue ledger; the audit then
 * pushes with ORBIT_PROMPT_LEDGER_PROJECTION=<outPath> and never opens queue.db.
 */
export async function exportPromptNumberLedgerProjection({
  dbPath,
  outPath,
  numbers,
  loadDatabase = async () => (await import('better-sqlite3')).default,
  now = new Date(),
} = {}) {
  if (!outPath) throw new Error('--export-ledger-projection needs an output path.');
  if (!dbPath || !existsSync(dbPath)) throw new Error(`queue ledger is unavailable at ${dbPath}; cannot export a projection.`);
  const Database = await loadDatabase();
  const ledgerCopy = await copyLedgerForReadOnlyGate(dbPath, Database);
  let db;
  try {
    db = new Database(ledgerCopy.copy, { readonly: true, fileMustExist: true });
    const projection = buildPromptNumberLedgerProjectionWithDb(db, { numbers, now });
    const target = resolve(outPath);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(projection, null, 2)}\n`);
    renameSync(temporary, target);
    return projection;
  } finally {
    try { db?.close(); } catch { /* best effort close */ }
    try { rmSync(ledgerCopy.directory, { recursive: true, force: true }); } catch { /* best effort scratch cleanup */ }
  }
}

function readProjectionEvidence({ commits, refs, projectionPath, gitExec, writeError, now }) {
  let projection;
  try {
    projection = JSON.parse(readFileSync(projectionPath, 'utf8'));
  } catch (error) {
    writeError('[pre-push] Prompt-number ledger gate... FAILED');
    writeError(`[orbit prompt-number gate] ledger projection is unavailable at ${projectionPath} (${error?.message || error}); refusing tagged prompt commits.`);
    return null;
  }
  const correctionLedgers = committedCorrectionLedgers(refs, gitExec);
  const checked = validatePromptNumberLedgerProjection(projection, {
    requiredNumbers: promptNumbersConsultedForPush(commits, correctionLedgers),
    now,
  });
  if (!checked.valid) {
    writeError('[pre-push] Prompt-number ledger gate... FAILED');
    for (const error of checked.errors) writeError(`[orbit prompt-number gate] ${error}`);
    return null;
  }
  return { assignments: checked.assignments, promptRows: checked.promptRows, correctionLedgers };
}

async function enforcePromptNumberPolicy({
  commits, assignments, promptRows, correctionLedgers, gitExec, repoPath, findPatchEquivalentPairs, commitContains, writeError,
}) {
  const boundPairs = boundCommitPairsForPromptNumberPush({ commits, assignments });
  const equivalentPairs = boundPairs.length
    ? await findPatchEquivalentPairs(repoPath, boundPairs)
    : new Set();
  const failures = validatePromptNumberPush({
    commits,
    assignments,
    promptRows,
    correctionLedgers,
    branch: gitExec(['branch', '--show-current']),
    patchEquivalent: (leftCommit, rightCommit) => equivalentPairs?.has(
      canonicalPatchPairKey(leftCommit, rightCommit),
    ) === true,
    commitContains,
  });
  if (failures.length) {
    writeError('[pre-push] Prompt-number ledger gate... FAILED');
    for (const failure of failures) writeError(`[orbit prompt-number gate] ${failure.message}`);
    return 1;
  }
  return 0;
}

export function formatPromptNumberGateFailure(error) {
  const reason = String(error?.message || error || 'Unknown prompt-number ledger gate failure.').trim();
  const lines = [`[orbit prompt-number gate] ${reason}`];
  if (/NODE_MODULE_VERSION|compiled against a different Node\.js version|module version mismatch/i.test(reason)) {
    lines.push(
      '[orbit prompt-number gate] better-sqlite3 ABI mismatch detected. '
      + 'Run this gate through Electron: node scripts/run-electron-node-script.mjs scripts/prompt-number-pre-push-gate.mjs <same arguments>',
    );
  }
  return lines;
}

function reportFailure(error, writeError = console.error) {
  writeError('[pre-push] Prompt-number ledger gate... FAILED');
  for (const line of formatPromptNumberGateFailure(error)) writeError(line);
  return 1;
}

export async function runPromptNumberPrePushGate({
  refs = readRefs(),
  collectPushedCommits = pushedCommits,
  loadDatabase = async () => (await import('better-sqlite3')).default,
  dbPath = arg('--db') || join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'queue.db'),
  gitExec = git,
  repoPath = resolve('.'),
  findPatchEquivalentPairs = findPatchEquivalentCommitPairs,
  commitContains = (descendant, ancestor) => gitCommitContains(repoPath, descendant, ancestor),
  writeError = console.error,
  projectionPath = arg('--ledger-projection'),
  now = new Date(),
} = {}) {
  if (!refs.length) return 0;
  let commits;
  try {
    commits = collectPushedCommits(refs);
  } catch (error) {
    if (error instanceof UnknownRemoteRevisionError || error?.code === 'UNKNOWN_REMOTE_REVISION') {
      writeError('[pre-push] unknown revision, fetch required');
      writeError(`[orbit prompt-number gate] ${error.message}`);
      return 1;
    }
    return reportFailure(error, writeError);
  }
  if (projectionPath) {
    // A projection replaces the database copy entirely: queue.db is never opened.
    try {
      const evidence = readProjectionEvidence({ commits, refs, projectionPath, gitExec, writeError, now });
      if (!evidence) return 1;
      return await enforcePromptNumberPolicy({
        commits, ...evidence, gitExec, repoPath, findPatchEquivalentPairs, commitContains, writeError,
      });
    } catch (error) {
      return reportFailure(error, writeError);
    }
  }
  if (!existsSync(dbPath)) {
    writeError('[pre-push] Prompt-number ledger gate... FAILED');
    writeError(`[orbit prompt-number gate] queue ledger is unavailable at ${dbPath}; refusing tagged prompt commits.`);
    return 1;
  }
  let Database;
  let db;
  let ledgerCopy = null;
  try {
    Database = await loadDatabase();
    ledgerCopy = await copyLedgerForReadOnlyGate(dbPath, Database);
    db = new Database(ledgerCopy.copy, { readonly: true, fileMustExist: true });
    const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='prompt_number_assignments'").get();
    if (!has) {
      writeError('[pre-push] Prompt-number ledger gate... FAILED');
      writeError('[orbit prompt-number gate] prompt-number ledger schema is unavailable.');
      return 1;
    }
    const assignments = db.prepare('SELECT * FROM prompt_number_assignments').all();
    const promptRows = readPromptRowsForGate(db);
    const correctionLedgers = committedCorrectionLedgers(refs, gitExec);
    return await enforcePromptNumberPolicy({
      commits, assignments, promptRows, correctionLedgers, gitExec, repoPath, findPatchEquivalentPairs, commitContains, writeError,
    });
  } catch (error) {
    return reportFailure(error, writeError);
  } finally {
    try { db?.close(); } catch { /* failure reason above remains authoritative */ }
    try { if (ledgerCopy?.directory) rmSync(ledgerCopy.directory, { recursive: true, force: true }); } catch { /* best effort scratch cleanup */ }
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly && arg('--export-ledger-projection')) {
  exportPromptNumberLedgerProjection({
    dbPath: arg('--db') || join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'queue.db'),
    outPath: arg('--export-ledger-projection'),
    numbers: String(arg('--numbers') || '').split(',').map(value => value.trim()).filter(Boolean),
  })
    .then(projection => {
      console.log(`[orbit prompt-number gate] wrote ledger projection for #${projection.numbers.join(', #')}: `
        + `${projection.assignments.length} assignment(s), ${projection.promptRows.length} queue row(s).`);
    })
    .catch(error => { process.exitCode = reportFailure(error); });
} else if (invokedDirectly) {
  runPromptNumberPrePushGate()
    .then(status => { process.exitCode = status; })
    .catch(error => { process.exitCode = reportFailure(error); });
}
