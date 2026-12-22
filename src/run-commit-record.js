import { createHash } from 'node:crypto';
import { execFile } from './managed-child-process.js';
import { promisify } from 'node:util';
import { runGitInWorker } from './git-executor.js';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { runCommitRecordsDir } from './paths.js';
import { observeJobLifecycleEvent } from './job-lifecycle-ledger.js';

const require = createRequire(import.meta.url);
const HASH_RE = /^[a-f0-9]{7,64}$/i;
const GIT_HOOK_NAMES = Object.freeze([
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit',
  'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive',
  'update', 'proc-receive', 'post-receive', 'post-update', 'push-to-checkout',
  'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman',
]);

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* Windows inherits ACLs. */ }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function safeSegment(value) {
  const text = String(value || '').trim();
  const readable = text.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return readable || createHash('sha256').update(text || 'missing').digest('hex').slice(0, 24);
}

// Preserve #7482's bound: an inherited pipe once kept a probe waiting for
// 25.6 minutes. Both discovery steps now yield while the subprocess runs.
const GIT_PROBE_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

// Resolving git's path does not change while Orbit runs, so the lookup spawns
// once instead of once per launch.
let cachedGitExecutable = null;
async function resolveGitExecutable(exec = execFileAsync) {
  if (cachedGitExecutable) return cachedGitExecutable;
  try {
    const result = await exec(process.platform === 'win32' ? 'where' : 'which', ['git'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const found = String(result.stdout || '').split(/\r?\n/)[0].trim();
    if (found) cachedGitExecutable = found;
    return found || 'git';
  } catch {
    return 'git';
  }
}

async function resolveExistingHooksPath(worktreePath, runGit = runGitInWorker) {
  const options = { encoding: 'utf8', timeout: GIT_PROBE_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, label: 'run-commit-hooks' };
  const config = await runGit(worktreePath, ['config', '--path', '--get', 'core.hooksPath'], options);
  const configured = config.status === 0 ? String(config.stdout || '').trim() : '';
  if (configured) return isAbsolute(configured) ? resolve(configured) : resolve(worktreePath, configured);
  const result = await runGit(worktreePath, ['rev-parse', '--git-path', 'hooks'], options);
  if (result.status !== 0) return null;
  const defaultPath = String(result.stdout || '').trim();
  return isAbsolute(defaultPath) ? resolve(defaultPath) : resolve(worktreePath, defaultPath);
}

function isRunnableHook(path) {
  if (!path || !existsSync(path)) return false;
  const stat = statSync(path);
  return stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0);
}

export function appendGitConfigEnvironment(env = {}, key, value) {
  const next = { ...env };
  let count = Number.parseInt(String(next.GIT_CONFIG_COUNT || '0'), 10);
  if (!Number.isInteger(count) || count < 0) count = 0;
  next[`GIT_CONFIG_KEY_${count}`] = key;
  next[`GIT_CONFIG_VALUE_${count}`] = value;
  next.GIT_CONFIG_COUNT = String(count + 1);
  return next;
}

function recorderSource(betterSqliteEntry) {
  return `'use strict';
const { execFileSync } = require(${JSON.stringify(require.resolve('./managed-child-process.cjs'))});
const { mkdirSync, openSync, closeSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const Database = require(${JSON.stringify(betterSqliteEntry)});
const request = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const git = args => String(execFileSync(request.gitExecutable, args, { cwd: request.worktreePath, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }) || '').trim();
const hash = git(['rev-parse', 'HEAD']).toLowerCase();
// The hook fires for any commit made with the run's environment, including in
// another repository; the run worktree still on its baseline made no commit.
if (!/^[a-f0-9]{7,64}$/.test(hash) || hash === request.baselineCommit) process.exit(0);
let branch = null;
try { branch = git(['symbolic-ref', '--short', '-q', 'HEAD']) || null; } catch {}
const recordedAt = new Date().toISOString();
const receipt = { schemaVersion: 1, source: 'recorded', queueRowId: request.queueRowId, project: request.project, commitHash: hash, branch: branch || request.runBranch || null, baselineCommit: request.baselineCommit, runToken: request.runToken, launchAttemptId: request.launchAttemptId || null, recordedAt };
mkdirSync(request.receiptsDir, { recursive: true });
const receiptPath = join(request.receiptsDir, hash + '.json');
const temporary = receiptPath + '.' + process.pid + '.tmp';
try { const fd = openSync(temporary, 'wx', 0o600); closeSync(fd); writeFileSync(temporary, JSON.stringify(receipt) + '\\n', { encoding: 'utf8', mode: 0o600 }); renameSync(temporary, receiptPath); } catch (error) { if (error.code !== 'EEXIST') throw error; }
const db = new Database(request.queueDbPath);
db.pragma('busy_timeout = 10000');
const persist = db.transaction(() => {
  const row = db.prepare('SELECT id, project, launch_attempt_id, root_queue_row_id, authoritative_prompt_number, prompt_number, initial_head, metadata FROM prompts WHERE id = ?').get(request.queueRowId);
  if (!row || row.project !== request.project) throw new Error('run commit row identity mismatch');
  if (request.launchAttemptId && row.launch_attempt_id && String(row.launch_attempt_id) !== String(request.launchAttemptId)) throw new Error('run commit launch attempt mismatch');
  const metadata = (() => { try { return JSON.parse(row.metadata || '{}') || {}; } catch { return {}; } })();
  const activeRecord = metadata.commitAttributionRecord || {};
  if (activeRecord.expected !== true || String(activeRecord.runToken || '') !== String(request.runToken)) throw new Error('run commit token is no longer active');
  const conflict = db.prepare('SELECT queue_row_id FROM prompt_run_commits WHERE project = ? AND commit_hash = ?').get(request.project, hash);
  if (conflict && Number(conflict.queue_row_id) !== Number(request.queueRowId)) throw new Error('run commit already belongs to another queue row');
  const existing = db.prepare('SELECT * FROM prompt_run_commits WHERE project = ? AND commit_hash = ?').get(request.project, hash);
  if (!existing) {
    const sequence = Number(db.prepare('SELECT COALESCE(MAX(commit_sequence), 0) AS value FROM prompt_run_commits WHERE queue_row_id = ? AND run_token = ?').get(request.queueRowId, request.runToken).value) + 1;
    db.prepare('INSERT INTO prompt_run_commits (queue_row_id, project, commit_hash, commit_sequence, run_branch, baseline_commit, run_token, launch_attempt_id, record_source, receipt_path, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(request.queueRowId, request.project, hash, sequence, receipt.branch, request.baselineCommit, request.runToken, request.launchAttemptId || null, 'post-commit-hook', receiptPath, recordedAt);
  }
  const identity = metadata.canonicalRunIdentity || {};
  const owned = db.prepare('SELECT queue_row_id FROM prompt_commit_ownership WHERE project = ? AND commit_hash = ?').get(request.project, hash);
  if (owned && Number(owned.queue_row_id) !== Number(request.queueRowId)) throw new Error('commit ownership conflict');
  db.prepare('INSERT OR IGNORE INTO prompt_commit_ownership (project, commit_hash, queue_row_id, root_queue_row_id, authoritative_prompt_number, ownership_source, is_task_commit, evidence_json, project_root, prompt_number, source_node, canonical_ref, baseline_commit, verification_source, verified_at, run_identity_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(request.project, hash, request.queueRowId, row.root_queue_row_id || row.id, row.authoritative_prompt_number || row.prompt_number || null, 'recorded-post-commit', JSON.stringify(receipt), request.worktreePath, row.authoritative_prompt_number || row.prompt_number || null, identity.sourceNode || null, identity.canonicalRef || null, request.baselineCommit || row.initial_head || null, 'recorded', recordedAt, JSON.stringify(identity));
  metadata.commitAttributionRecord = { ...(metadata.commitAttributionRecord || {}), expected: true, version: 1, source: 'recorded', runToken: request.runToken, launchAttemptId: request.launchAttemptId || null, lastCommitHash: hash, lastRecordedAt: recordedAt };
  db.prepare('UPDATE prompts SET commit_verified_at = COALESCE(commit_verified_at, ?), commit_verified_hash = ?, metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(recordedAt, hash, JSON.stringify(metadata), request.queueRowId);
});
try { persist(); } finally { db.close(); }
`;
}

function proxyHookSource(originalPath) {
  return `#!/bin/sh\nexec ${shellQuote(originalPath)} "$@"\n`;
}

// #7610 — the run-scoped pre-push hook's own record of what it was asked to
// push. File reads only (no database, no dependency of its own), because a
// pre-push run must never fail on infrastructure. A push made with
// `--no-verify` never reaches this hook, so the run then has commits on the
// remote and no record of a push: that difference is the whole detection.
//
// The run identity is carried by the record DIRECTORY (q<row>-<token>), which
// provisionRunCommitRecorder already names, so the file body does not restate
// it and cannot disagree with it.
function pushRecorderSource() {
  return `'use strict';
const { execFileSync } = require(${JSON.stringify(require.resolve('./managed-child-process.cjs'))});
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const refsText = readFileSync(process.argv[3], 'utf8');
const zero = '0000000000000000000000000000000000000000';
const git = args => {
  try { return String(execFileSync(request.gitExecutable, args, { cwd: request.worktreePath, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 20000 }) || '').trim(); }
  catch { return ''; }
};
const refs = [];
const pushedCommits = new Set();
for (const line of refsText.split(/\\r?\\n/)) {
  if (!line.trim()) continue;
  const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\\s+/);
  const deletion = !localSha || localSha === zero;
  const range = deletion ? null : (remoteSha && remoteSha !== zero ? remoteSha + '..' + localSha : localSha);
  if (range) {
    for (const hash of git(['log', '--format=%H', range]).split(/\\r?\\n/)) {
      const normalized = hash.trim().toLowerCase();
      if (/^[a-f0-9]{7,64}$/.test(normalized)) pushedCommits.add(normalized);
    }
  }
  refs.push({ localRef: localRef || null, localSha: (localSha || '').toLowerCase() || null, remoteRef: remoteRef || null, remoteSha: (remoteSha || '').toLowerCase() || null, deletion });
}
const recordedAt = new Date().toISOString();
const record = { schemaVersion: 1, source: 'pre-push-hook', queueRowId: request.queueRowId, project: request.project, refs, pushedCommits: [...pushedCommits], recordedAt };
mkdirSync(request.pushesDir, { recursive: true });
const recordPath = join(request.pushesDir, recordedAt.replace(/[:.]/g, '-') + '-' + process.pid + '.json');
const temporary = recordPath + '.tmp';
writeFileSync(temporary, JSON.stringify(record) + '\\n', { encoding: 'utf8', mode: 0o600 });
renameSync(temporary, recordPath);
`;
}

// Runs the ORIGINAL hook first, with the same stdin it would have received, and
// only records the push when that hook allowed it. A refused push therefore
// leaves no record — recording before the decision would let a blocked push
// suppress a later genuine gap. The ref list can only be read once, so it is
// teed to a file first.
function prePushHookSource({ originalPath, nodeExecutable, recorderPath, requestPath, refsPath }) {
  const original = originalPath
    ? `${shellQuote(originalPath)} "$@" <"$ORBIT_PRE_PUSH_REFS" || _orbit_pre_push_status=$?\n`
    : '';
  return `#!/bin/sh
_orbit_pre_push_status=0
ORBIT_PRE_PUSH_REFS=${shellQuote(refsPath)}
export ORBIT_PRE_PUSH_REFS
cat >"$ORBIT_PRE_PUSH_REFS"
${original}if [ "$_orbit_pre_push_status" -eq 0 ]; then
  if [ -n "\${ORBIT_AGENT_HOST_PORT:-}\${ORBIT_AGENT_HOST_SOCKET:-}" ]; then
    "$ORBIT_AGENT_HOST_NODE" "$ORBIT_AGENT_HOST_HELPER" hook pre-push >/dev/null 2>&1 || true
  else
    ELECTRON_RUN_AS_NODE=1 ${shellQuote(nodeExecutable)} ${shellQuote(recorderPath)} ${shellQuote(requestPath)} "$ORBIT_PRE_PUSH_REFS" >/dev/null 2>&1 || true
  fi
fi
exit "$_orbit_pre_push_status"
`;
}

function commitMessageGuardSource(betterSqliteEntry) {
  return `'use strict';
const Database = require(${JSON.stringify(betterSqliteEntry)});
const { execFileSync } = require(${JSON.stringify(require.resolve('./managed-child-process.cjs'))});
const { readFileSync, writeFileSync } = require('node:fs');
const { devNull } = require('node:os');
const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (request.repositoryScope?.projectRelativePath) {
  const paths = String(execFileSync(request.gitExecutable, ['diff', '--cached', '--no-renames', '--name-only', '-z'], { cwd: request.worktreePath, encoding: 'utf8', windowsHide: true }) || '').split('\\0').filter(Boolean);
  const allowed = request.repositoryScope.allowedRepositoryPaths || [request.repositoryScope.projectRelativePath];
  const outside = paths.filter(path => !allowed.some(root => root === '' || path === root || path.startsWith(root + '/')));
  if (outside.length) {
    console.error('[orbit project scope] Refusing staged paths outside this registered project: ' + outside.join(', '));
    process.exit(1);
  }
}
const messagePath = process.argv[3];
const message = readFileSync(messagePath, 'utf8');
if (request.launchAttemptId) {
  // Parse and format without loading repository trailer commands in the host hook.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const updated = execFileSync(request.gitExecutable, [
    'interpret-trailers', '--if-exists=addIfDifferent', '--if-missing=add',
    '--trailer', 'Orbit-Run-Id: ' + request.launchAttemptId,
  ], {
    cwd: request.worktreePath, encoding: 'utf8', windowsHide: true, input: message,
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull,
      GIT_DIR: process.argv[2] + '/no-git-dir',
    },
  });
  if (updated !== message) writeFileSync(messagePath, updated, 'utf8');
}
const subject = message.split(/\\r?\\n/)[0];
const match = subject.match(/(?:^|\\W)(?:Prompt\\s*#|#)(\\d+[a-z]*)(?![a-z\\d])/i);
if (!match) process.exit(0);
const label = match[1].toLowerCase();
// Linux sandboxed runs cannot read Orbit's queue database, so the owner writes
// exactly what this guard needs into the request at launch (#promptNumberGuard).
const snapshot = request.promptNumberGuard || null;
const db = snapshot ? null : new Database(request.queueDbPath, { readonly: true });
db?.pragma('busy_timeout = 10000');
try {
  const row = db
    ? db.prepare('SELECT id, project, prompt_number, authoritative_prompt_number, metadata FROM prompts WHERE id = ?').get(request.queueRowId)
    : snapshot.row;
  if (!row || row.project !== request.project) throw new Error('run commit row identity mismatch');
  let metadata = {};
  try { metadata = JSON.parse(row.metadata || '{}') || {}; } catch {}
  const currentAssignmentId = String(metadata.promptNumberAssignmentId || '').trim() || null;
  const currentIdentity = metadata.canonicalRunIdentity || {};
  const currentSource = String(metadata.promptNumberSourceNodeId || currentIdentity.sourceNode || currentIdentity.source_node || 'unknown');
  const currentOwner = \`node=\${currentSource} queue_row_id=\${row.id} assignment=\${currentAssignmentId || 'unknown'}\`;
  const expectedLabel = String(row.authoritative_prompt_number || row.prompt_number || '').trim().toLowerCase();
  if (expectedLabel && label !== expectedLabel) {
    console.error(\`[orbit prompt-number guard] Refusing commit subject: \${subject}\`);
    console.error(\`[orbit prompt-number guard] Commit tag #\${label} does not match queue row \${row.id}'s authoritative prompt #\${expectedLabel}.\`);
    console.error(\`[orbit prompt-number guard] Committing owner: \${currentOwner}.\`);
    process.exit(1);
  }
  if (!/^\\d+$/.test(label)) process.exit(0);
  const number = Number(label);
  const hasAssignmentLedger = db
    ? db.prepare(\`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignments'\`).get()
    : snapshot.hasAssignmentLedger;
  if (!hasAssignmentLedger) process.exit(0);
  const collision = !db
    ? ((snapshot.assignments || []).find(a => (Number(a.assigned_number) === number || Number(a.canonical_number) === number)
        && (!currentAssignmentId || a.assignment_id !== currentAssignmentId)) || null)
    : db.prepare(\`
    SELECT assignment_id, source_node_id, authority_node_id, queue_row_id, state
      FROM prompt_number_assignments
     WHERE project = ? AND state != 'orphaned'
       AND (assigned_number = ? OR canonical_number = ?)
       AND (? IS NULL OR assignment_id != ?)
     ORDER BY created_at, assignment_id
     LIMIT 1
  \`).get(request.project, number, number, currentAssignmentId, currentAssignmentId);
  if (!collision) process.exit(0);
  const existingOwner = \`node=\${collision.source_node_id} queue_row_id=\${collision.queue_row_id == null ? 'unbound' : collision.queue_row_id} assignment=\${collision.assignment_id}\`;
  console.error(\`[orbit prompt-number guard] Refusing commit subject: \${subject}\`);
  console.error(\`[orbit prompt-number guard] Prompt #\${label} is bound to another live prompt_number_assignments owner.\`);
  console.error(\`[orbit prompt-number guard] Existing owner: \${existingOwner}.\`);
  console.error(\`[orbit prompt-number guard] Committing owner: \${currentOwner}.\`);
  process.exit(1);
} finally {
  db?.close();
}
`;
}

/**
 * What the commit-message guard reads from the queue database, captured at
 * launch for runs whose sandbox cannot read it (Linux Claude hides undeclared
 * home paths). Holds this row's prompt-number identity and only the live
 * assignments its commits could collide with -- no prompt text and no other
 * project's rows -- instead of granting the agent the whole database.
 */
export function capturePromptNumberGuardSnapshot({ queueDbPath, queueRowId, project, betterSqliteEntry = require.resolve('better-sqlite3') }) {
  const Database = require(betterSqliteEntry);
  const db = new Database(queueDbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 10000');
    const raw = db.prepare('SELECT id, project, prompt_number, authoritative_prompt_number, metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    if (!raw || raw.project !== project) throw new Error('run commit row identity mismatch');
    let metadata = {};
    try { metadata = JSON.parse(raw.metadata || '{}') || {}; } catch { /* identity fields only */ }
    const identity = metadata.canonicalRunIdentity || {};
    const row = { id: raw.id, project: raw.project, prompt_number: raw.prompt_number,
      authoritative_prompt_number: raw.authoritative_prompt_number,
      metadata: JSON.stringify({
        promptNumberAssignmentId: metadata.promptNumberAssignmentId || null,
        promptNumberSourceNodeId: metadata.promptNumberSourceNodeId || null,
        canonicalRunIdentity: { sourceNode: identity.sourceNode || identity.source_node || null },
      }) };
    const hasAssignmentLedger = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignments'").get();
    let assignments = [];
    if (hasAssignmentLedger) {
      // A row with a prompt number may only commit that number, so only its
      // collisions matter; a row without one may commit any number.
      const expected = String(raw.authoritative_prompt_number || raw.prompt_number || '').trim();
      const columns = 'assignment_id, source_node_id, queue_row_id, assigned_number, canonical_number';
      assignments = /^\d+$/.test(expected)
        ? db.prepare(`SELECT ${columns} FROM prompt_number_assignments WHERE project = ? AND state != 'orphaned' AND (assigned_number = ? OR canonical_number = ?) ORDER BY created_at, assignment_id`).all(project, Number(expected), Number(expected))
        : (expected ? [] : db.prepare(`SELECT ${columns} FROM prompt_number_assignments WHERE project = ? AND state != 'orphaned' ORDER BY created_at, assignment_id`).all(project));
    }
    return { capturedAt: new Date().toISOString(), row, hasAssignmentLedger, assignments };
  } finally {
    db.close();
  }
}

function commitMsgHookSource({ originalPath, nodeExecutable, guardPath, requestPath }) {
  const original = originalPath
    ? `${shellQuote(originalPath)} "$@" || exit $?\n`
    : '';
  return `#!/bin/sh
${original}if [ -n "\${ORBIT_AGENT_HOST_PORT:-}\${ORBIT_AGENT_HOST_SOCKET:-}" ]; then
  "$ORBIT_AGENT_HOST_NODE" "$ORBIT_AGENT_HOST_HELPER" hook commit-message "$1"
else
  ELECTRON_RUN_AS_NODE=1 ${shellQuote(nodeExecutable)} ${shellQuote(guardPath)} ${shellQuote(requestPath)} "$1"
fi
`;
}

function postCommitHookSource({ originalPath, nodeExecutable, recorderPath, requestPath, errorPath }) {
  const original = originalPath
    ? `${shellQuote(originalPath)} "$@" || _orbit_original_status=$?\n`
    : '';
  return `#!/bin/sh
_orbit_original_status=0
${original}if [ -n "\${ORBIT_AGENT_HOST_PORT:-}\${ORBIT_AGENT_HOST_SOCKET:-}" ]; then
  "$ORBIT_AGENT_HOST_NODE" "$ORBIT_AGENT_HOST_HELPER" hook post-commit 2>>${shellQuote(errorPath)} || true
else
  ELECTRON_RUN_AS_NODE=1 ${shellQuote(nodeExecutable)} ${shellQuote(recorderPath)} ${shellQuote(requestPath)} 2>>${shellQuote(errorPath)} || true
fi
exit "$_orbit_original_status"
`;
}

/**
 * Install a run-scoped post-commit observer without changing repository config.
 * core.hooksPath is injected only into the coding-agent environment; existing
 * hooks are proxied so the repository's commit behavior remains intact.
 */
export async function provisionRunCommitRecorder({
  queueRowId,
  project,
  worktreePath,
  baselineCommit,
  runToken,
  launchAttemptId = null,
  runBranch = null,
  queueDbPath,
  recordsRoot = runCommitRecordsDir,
  runGit = runGitInWorker,
  nodeExecutable = process.execPath,
  betterSqliteEntry = require.resolve('better-sqlite3'),
  repositoryScope = null,
  promptNumber = null,
  env = {},
  platform = process.platform,
} = {}) {
  if (!Number.isInteger(Number(queueRowId)) || Number(queueRowId) <= 0) throw new Error('queueRowId is required');
  if (!project || !worktreePath || !queueDbPath) throw new Error('project, worktreePath, and queueDbPath are required');
  if (!HASH_RE.test(String(baselineCommit || ''))) throw new Error('baselineCommit must be a commit hash');
  if (!String(runToken || '').trim()) throw new Error('runToken is required');

  const tokenSegment = safeSegment(runToken);
  const runDir = join(recordsRoot, `q${Number(queueRowId)}-${tokenSegment}`);
  const hooksDir = join(runDir, 'hooks');
  const receiptsDir = join(runDir, 'receipts');
  ensurePrivateDir(hooksDir);
  ensurePrivateDir(receiptsDir);
  const originalHooksDir = await resolveExistingHooksPath(worktreePath, runGit);
  for (const hookName of GIT_HOOK_NAMES) {
    // post-commit and pre-push are written explicitly below: post-commit
    // attributes the run's commits, pre-push records the push itself (#7610)
    // and then runs the repository's own hook with the same stdin.
    if (hookName === 'post-commit' || hookName === 'pre-push') continue;
    const original = originalHooksDir ? join(originalHooksDir, hookName) : null;
    if (!isRunnableHook(original)) continue;
    const proxy = join(hooksDir, hookName);
    writeFileSync(proxy, proxyHookSource(original), { encoding: 'utf8', mode: 0o700 });
    try { chmodSync(proxy, 0o700); } catch { /* best effort */ }
  }

  const pushesDir = join(runDir, 'pushes');
  const recorderPath = join(runDir, 'record-commit.cjs');
  const commitGuardPath = join(runDir, 'guard-commit-message.cjs');
  const pushRecorderPath = join(runDir, 'record-push.cjs');
  const requestPath = join(runDir, 'request.json');
  const errorPath = join(runDir, 'recorder-errors.log');
  const pushRefsPath = join(runDir, 'push-refs.txt');
  const gitExecutable = await resolveGitExecutable();
  const request = {
    schemaVersion: 1, repositoryScope,
    queueRowId: Number(queueRowId), project: String(project), worktreePath: resolve(worktreePath),
    baselineCommit: String(baselineCommit).toLowerCase(), runToken: String(runToken),
    launchAttemptId: launchAttemptId == null ? null : String(launchAttemptId),
    runBranch: String(runBranch || '').trim() || null,
    queueDbPath: resolve(queueDbPath), receiptsDir, pushesDir, gitExecutable,
  };
  // Linux has no host hook runtime and its Claude sandbox cannot read the queue
  // database, so the commit guard checks against a launch-time snapshot.
  // If capture fails the guard falls back to opening the database, which a
  // sandboxed run cannot do, so its commits are refused: fail closed.
  if (platform === 'linux') {
    try {
      request.promptNumberGuard = capturePromptNumberGuardSnapshot({
        queueDbPath: request.queueDbPath, queueRowId: request.queueRowId, project: request.project, betterSqliteEntry,
      });
    } catch { /* fail closed, see above */ }
  }
  writeFileSync(recorderPath, recorderSource(betterSqliteEntry), { encoding: 'utf8', mode: 0o600 });
  writeFileSync(commitGuardPath, commitMessageGuardSource(betterSqliteEntry), { encoding: 'utf8', mode: 0o600 });
  writeFileSync(pushRecorderPath, pushRecorderSource(), { encoding: 'utf8', mode: 0o600 });
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const originalCommitMsg = originalHooksDir ? join(originalHooksDir, 'commit-msg') : null;
  const commitMsgPath = join(hooksDir, 'commit-msg');
  writeFileSync(commitMsgPath, commitMsgHookSource({
    originalPath: isRunnableHook(originalCommitMsg) ? originalCommitMsg : null,
    nodeExecutable, guardPath: commitGuardPath, requestPath,
  }), { encoding: 'utf8', mode: 0o700 });
  try { chmodSync(commitMsgPath, 0o700); } catch { /* best effort */ }
  const originalPostCommit = originalHooksDir ? join(originalHooksDir, 'post-commit') : null;
  const postCommitPath = join(hooksDir, 'post-commit');
  writeFileSync(postCommitPath, postCommitHookSource({
    originalPath: isRunnableHook(originalPostCommit) ? originalPostCommit : null,
    nodeExecutable, recorderPath, requestPath, errorPath,
  }), { encoding: 'utf8', mode: 0o700 });
  try { chmodSync(postCommitPath, 0o700); } catch { /* best effort */ }
  const originalPrePush = originalHooksDir ? join(originalHooksDir, 'pre-push') : null;
  const prePushPath = join(hooksDir, 'pre-push');
  writeFileSync(prePushPath, prePushHookSource({
    originalPath: isRunnableHook(originalPrePush) ? originalPrePush : null,
    nodeExecutable, recorderPath: pushRecorderPath, requestPath, refsPath: pushRefsPath,
  }), { encoding: 'utf8', mode: 0o700 });
  try { chmodSync(prePushPath, 0o700); } catch { /* best effort */ }

  const gitDirResult = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: GIT_PROBE_TIMEOUT_MS });
  if (gitDirResult.status !== 0) throw new Error('Run hook Git directory is unavailable');
  // Keep executable source and request identity in the owner, not in mutable
  // run files that a sandboxed client could turn into host code or DB paths.
  const pinnedHook = (source, extraArgs = []) => ({ command: nodeExecutable,
    args: ['-e', source.replace(/^const request = .*;$/m, () => `const request = ${JSON.stringify(request)};`), 'orbit-run-hook', requestPath, ...extraArgs] });
  return {
    env: { ...appendGitConfigEnvironment(env, 'core.hooksPath', hooksDir),
      ORBIT_RUN_COMMIT_MSG_HOOK: commitMsgPath,
      ORBIT_RUN_PROMPT_NUMBER: String(promptNumber || ''),
    },
    hostHooks: {
      'commit-message': { ...pinnedHook(commitMessageGuardSource(betterSqliteEntry)),
        messageRoots: [worktreePath, runDir, gitDirResult.stdout.trim()] },
      'post-commit': pinnedHook(recorderSource(betterSqliteEntry)),
      'pre-push': pinnedHook(pushRecorderSource(), [pushRefsPath]),
    },
    // Preserve the configured repository hooks under the native default-deny
    // filesystem. This grants read/execute only, never host-hook mutation.
    readOnlyDirs: originalHooksDir && existsSync(originalHooksDir)
      ? [realpathSync(originalHooksDir)] : [],
    runDir, hooksDir, receiptsDir, pushesDir, request,
    metadata: {
      expected: true, version: 1, source: 'recorded', runToken: request.runToken,
      launchAttemptId: request.launchAttemptId, runBranch: request.runBranch,
      baselineCommit: request.baselineCommit, provisionedAt: new Date().toISOString(),
    },
  };
}

function parseJson(value) {
  try { return JSON.parse(String(value || '')); } catch { return null; }
}

/** Read ordered commit-time evidence. DB rows win; receipt files are a durable
 * crash/lock fallback and are never inferred from Git history. */
export function getRecordedRunCommits(db, queueRowId, {
  recordsRoot = runCommitRecordsDir,
  runToken = null,
  launchAttemptId = null,
} = {}) {
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) return [];
  let currentRunToken = String(runToken || '').trim() || null;
  let currentLaunchAttemptId = launchAttemptId == null ? null : String(launchAttemptId);
  if (!currentRunToken) {
    try {
      const row = db.prepare('SELECT launch_attempt_id, metadata FROM prompts WHERE id = ?').get(id);
      const metadata = parseJson(row?.metadata) || {};
      currentRunToken = String(metadata.commitAttributionRecord?.runToken || '').trim() || null;
      if (currentLaunchAttemptId == null) {
        currentLaunchAttemptId = metadata.commitAttributionRecord?.launchAttemptId == null
          ? (row?.launch_attempt_id == null ? null : String(row.launch_attempt_id))
          : String(metadata.commitAttributionRecord.launchAttemptId);
      }
    } catch { /* a minimal/legacy schema can still read all row evidence */ }
  }
  const belongsToCurrentAttempt = record => {
    if (currentRunToken && String(record?.runToken || record?.run_token || '') !== currentRunToken) return false;
    if (currentLaunchAttemptId != null) {
      const candidate = record?.launchAttemptId ?? record?.launch_attempt_id;
      if (candidate != null && String(candidate) !== currentLaunchAttemptId) return false;
    }
    return true;
  };
  let rows = [];
  try {
    rows = currentRunToken
      ? db.prepare(`SELECT * FROM prompt_run_commits WHERE queue_row_id = ? AND run_token = ? ORDER BY commit_sequence, id`).all(id, currentRunToken)
      : db.prepare(`SELECT * FROM prompt_run_commits WHERE queue_row_id = ? ORDER BY commit_sequence, id`).all(id);
  } catch { rows = []; }
  const byHash = new Map(rows.filter(belongsToCurrentAttempt).map(row => [String(row.commit_hash || '').toLowerCase(), {
    hash: String(row.commit_hash || '').toLowerCase(), sequence: Number(row.commit_sequence),
    branch: row.run_branch || null, baselineCommit: row.baseline_commit || null,
    runToken: row.run_token || null, launchAttemptId: row.launch_attempt_id || null,
    recordedAt: row.recorded_at || null, recordSource: row.record_source || 'post-commit-hook',
  }]));
  if (existsSync(recordsRoot)) {
    for (const directory of readdirSync(recordsRoot).filter(name => name.startsWith(`q${id}-`)).sort()) {
      const receiptsDir = join(recordsRoot, directory, 'receipts');
      if (!existsSync(receiptsDir)) continue;
      for (const name of readdirSync(receiptsDir).filter(name => HASH_RE.test(name.replace(/\.json$/, ''))).sort()) {
        const receipt = parseJson(readFileSync(join(receiptsDir, name), 'utf8'));
        const hash = String(receipt?.commitHash || '').toLowerCase();
        if (!HASH_RE.test(hash) || Number(receipt?.queueRowId) !== id
          || !belongsToCurrentAttempt(receipt) || byHash.has(hash)) continue;
        byHash.set(hash, {
          hash, sequence: null, branch: receipt.branch || null,
          baselineCommit: receipt.baselineCommit || null, runToken: receipt.runToken || null,
          launchAttemptId: receipt.launchAttemptId || null, recordedAt: receipt.recordedAt || null,
          recordSource: 'post-commit-receipt',
        });
      }
    }
  }
  return [...byHash.values()].sort((left, right) => {
    if (left.sequence != null && right.sequence != null) return left.sequence - right.sequence;
    return String(left.recordedAt || '').localeCompare(String(right.recordedAt || ''));
  }).map((record, index) => ({
    ...record,
    sequence: record.sequence ?? index + 1,
    committedAt: record.recordedAt || null,
  }));
}

/** Resolve a commit-time run record back to its queue row. This is the
 * attribution authority used by server-side publication gates; Git history
 * alone cannot identify which run owns a commit. */
export function getRecordedRunCommitOwner(db, { project, commitHash, queueRowId = null } = {}) {
  const hash = String(commitHash || '').trim().toLowerCase();
  if (!db || !hash) return null;
  try {
    if (Number.isInteger(Number(queueRowId)) && Number(queueRowId) > 0) {
      return db.prepare(`
        SELECT p.*
          FROM prompt_run_commits c
          JOIN prompts p ON p.id = c.queue_row_id
         WHERE c.queue_row_id = ?
           AND lower(c.commit_hash) = ?
           AND (? IS NULL OR c.project = ?)
         ORDER BY c.id DESC LIMIT 1
      `).get(Number(queueRowId), hash, project == null ? null : String(project), project == null ? null : String(project)) || null;
    }
    return db.prepare(`
      SELECT p.*
        FROM prompt_run_commits c
        JOIN prompts p ON p.id = c.queue_row_id
       WHERE lower(c.commit_hash) = ?
         AND (? IS NULL OR c.project = ?)
       ORDER BY c.id DESC LIMIT 1
    `).get(hash, project == null ? null : String(project), project == null ? null : String(project)) || null;
  } catch {
    return null;
  }
}

/**
 * #7610 — every pre-push this run's own hook executed, in the order it ran.
 * Read from the run-scoped records directory the hook writer created; never
 * inferred from Git history. A run whose pre-push hook never ran (a push made
 * with `--no-verify`, which skips hooks entirely) has no file here, which is
 * exactly how an unverified push is detected.
 *
 * The run identity is the record directory (q<row>-<token>), so a caller that
 * knows which run it is asking about narrows with `runToken` and cannot receive
 * another attempt's pushes.
 */
export function getRecordedRunPushes(queueRowId, options = {}) {
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const recordsRoot = options.recordsRoot || runCommitRecordsDir;
  const wantedDirectory = options.runToken ? `q${id}-${safeSegment(options.runToken)}` : null;
  if (!existsSync(recordsRoot)) return [];
  let directories = [];
  try { directories = readdirSync(recordsRoot).sort(); } catch { return []; }
  const records = [];
  for (const directory of directories) {
    if (!directory.startsWith(`q${id}-`)) continue;
    if (wantedDirectory && directory !== wantedDirectory) continue;
    const pushesDir = join(recordsRoot, directory, 'pushes');
    if (!existsSync(pushesDir)) continue;
    let names = [];
    try { names = readdirSync(pushesDir).filter(name => name.endsWith('.json')).sort(); } catch { continue; }
    for (const name of names) {
      const parsed = parseJson(readFileSync(join(pushesDir, name), 'utf8'));
      if (!parsed || Number(parsed.queueRowId) !== id) continue;
      records.push({
        source: parsed.source || 'pre-push-hook',
        recordedAt: parsed.recordedAt || null,
        refs: Array.isArray(parsed.refs) ? parsed.refs : [],
        pushedCommits: (Array.isArray(parsed.pushedCommits) ? parsed.pushedCommits : [])
          .map(hash => String(hash || '').trim().toLowerCase())
          .filter(hash => HASH_RE.test(hash)),
      });
    }
  }
  return records.sort((left, right) => String(left.recordedAt || '').localeCompare(String(right.recordedAt || '')));
}

/** Record a commit made by Orbit itself during a live run (for
 * example runner-mode manifest commit). This is called immediately after the
 * successful commit command; it does not inspect surrounding Git history. */
export async function recordRunCommitAtCommitTime({
  db,
  queueRowId,
  commitHash,
  worktreePath,
  recordsRoot = runCommitRecordsDir,
  recordSource = 'runner-commit',
  runGit = runGitInWorker,
} = {}) {
  const id = Number(queueRowId);
  const hash = String(commitHash || '').trim().toLowerCase();
  if (!db || !Number.isInteger(id) || id <= 0 || !HASH_RE.test(hash)) {
    throw new Error('db, queueRowId, and commitHash are required');
  }
  const row = db.prepare(`SELECT id, project, launch_attempt_id, root_queue_row_id,
    authoritative_prompt_number, prompt_number, initial_head, metadata FROM prompts WHERE id = ?`).get(id);
  if (!row) throw new Error(`queue row ${id} not found`);
  const metadata = parseJson(row.metadata) || {};
  const request = metadata.commitAttributionRecord || {};
  const runToken = String(request.runToken || '').trim();
  if (request.expected !== true || !runToken) throw new Error(`queue row ${id} has no active commit attribution record`);
  const launchAttemptId = request.launchAttemptId == null ? null : String(request.launchAttemptId);
  if (launchAttemptId && row.launch_attempt_id && String(row.launch_attempt_id) !== launchAttemptId) {
    throw new Error('run commit launch attempt mismatch');
  }
  const recordedAt = new Date().toISOString();
  let branch = String(request.runBranch || '').trim() || null;
  if (!branch && worktreePath) {
    try {
      const result = await runGit(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD'], {
        timeout: GIT_PROBE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, label: 'run-commit-branch',
      });
      branch = result.status === 0 ? String(result.stdout || '').trim() || null : null;
    } catch { branch = null; }
  }
  const baselineCommit = String(request.baselineCommit || row.initial_head || '').trim().toLowerCase();
  if (!HASH_RE.test(baselineCommit)) throw new Error('active commit attribution record has no baseline commit');
  const receiptsDir = join(recordsRoot, `q${id}-${safeSegment(runToken)}`, 'receipts');
  ensurePrivateDir(receiptsDir);
  const receiptPath = join(receiptsDir, `${hash}.json`);
  const receipt = {
    schemaVersion: 1, source: 'recorded', queueRowId: id, project: row.project,
    commitHash: hash, branch, baselineCommit, runToken, launchAttemptId, recordedAt,
  };
  const temporary = `${receiptPath}.${process.pid}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    closeSync(fd);
    writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, receiptPath);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const persist = db.transaction(() => {
    const conflict = db.prepare('SELECT queue_row_id FROM prompt_run_commits WHERE project = ? AND commit_hash = ?').get(row.project, hash);
    if (conflict && Number(conflict.queue_row_id) !== id) throw new Error('run commit already belongs to another queue row');
    const existing = db.prepare('SELECT id FROM prompt_run_commits WHERE project = ? AND commit_hash = ?').get(row.project, hash);
    if (!existing) {
      const sequence = Number(db.prepare(`SELECT COALESCE(MAX(commit_sequence), 0) AS value
        FROM prompt_run_commits WHERE queue_row_id = ? AND run_token = ?`).get(id, runToken).value) + 1;
      db.prepare(`INSERT INTO prompt_run_commits
        (queue_row_id, project, commit_hash, commit_sequence, run_branch, baseline_commit,
         run_token, launch_attempt_id, record_source, receipt_path, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, row.project, hash, sequence, branch, baselineCommit, runToken,
          launchAttemptId, recordSource, receiptPath, recordedAt);
    }
    const identity = metadata.canonicalRunIdentity || {};
    const owned = db.prepare('SELECT queue_row_id FROM prompt_commit_ownership WHERE project = ? AND commit_hash = ?').get(row.project, hash);
    if (owned && Number(owned.queue_row_id) !== id) throw new Error('commit ownership conflict');
    db.prepare(`INSERT OR IGNORE INTO prompt_commit_ownership
      (project, commit_hash, queue_row_id, root_queue_row_id, authoritative_prompt_number,
       ownership_source, is_task_commit, evidence_json, project_root, prompt_number,
       source_node, canonical_ref, baseline_commit, verification_source, verified_at, run_identity_json)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.project, hash, id, row.root_queue_row_id || row.id,
        row.authoritative_prompt_number || row.prompt_number || null, `recorded-${recordSource}`,
        JSON.stringify(receipt), worktreePath || identity.projectRoot || null,
        row.authoritative_prompt_number || row.prompt_number || null, identity.sourceNode || null,
        identity.canonicalRef || null, baselineCommit, 'recorded', recordedAt, JSON.stringify(identity));
    metadata.commitAttributionRecord = {
      ...request, expected: true, version: 1, source: 'recorded', runToken,
      launchAttemptId, lastCommitHash: hash, lastRecordedAt: recordedAt,
    };
    db.prepare(`UPDATE prompts SET commit_verified_at = COALESCE(commit_verified_at, ?),
      commit_verified_hash = ?, metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(recordedAt, hash, JSON.stringify(metadata), id);
  });
  persist();
  observeJobLifecycleEvent({
    queueRowId: id, projectSlug: row.project, runToken, attemptId: launchAttemptId,
    eventType: 'task_commit_attributed', idempotencyKey: `task-commit:${row.project}:${hash}`,
    sourceSubsystem: 'run-commit-record', taskCommitSha: hash,
    attributionMethod: `recorded-${recordSource}`,
  });
  return receipt;
}
