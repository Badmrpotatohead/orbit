import { randomUUID } from 'node:crypto';
import { spawn } from './managed-child-process.js';
import { resolve, sep } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  ensureGitImportEntrySchema,
  listGitImportEntries,
  reconcileMissingGitImportEntries,
  upsertGitImportEntry,
} from './git-import-entry-store.js';
import { physicalRelativePath } from './physical-path-identity.js';
import { redact } from './redact.js';
import { redactVaultSecrets } from './vault-redaction.js';
import { scrubText } from './mcp-tools/app-read-workspace.js';

export const GIT_BOOTSTRAP_PARSER_VERSION = 'orbit-git-parser-v1';
export const GIT_BOOTSTRAP_DEFAULT_TOKEN_THRESHOLD = 250;
export const GIT_BOOTSTRAP_TOKEN_TTL_MS = 30 * 60 * 1000;
export const GIT_BOOTSTRAP_DEFAULT_DRY_RUN_MAX_COMMITS = 2_000;
export const GIT_BOOTSTRAP_DEFAULT_TIMEOUT_MS = 30_000;

const FULL_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NATIVE_SUBJECT_RE = /^\[([^\]\r\n]+)\] Prompt #(\d+) — (\S(?:.*\S)?)$/u;
const ORBIT_AUTO_SUBJECT_RE = /^(?:\S(?:.*\S)?\s)?\[orbit-auto\]$/u;
const CONVENTIONAL_SUBJECT_RE = /^(feat|fix|chore)(?:\([^\r\n)]*\))?[!]?:\s+/i;
const ACTIVE_COUNTER_BLOCKING_STATUSES = Object.freeze([
  'pending',
  'running',
  'pending_approval',
  'awaiting_approval',
]);
const GIT_REPOSITORY_ENV_KEYS = Object.freeze([
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
]);

function requiredText(value, field) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${field} is required.`);
  return normalized;
}

function decodeUtf8(buffer, context) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new Error(`${context} contains text that cannot be preserved as UTF-8.`);
  }
}

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of GIT_REPOSITORY_ENV_KEYS) delete env[key];
  return env;
}

function gitReadError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function runGit(cwd, args, {
  gitSpawner = spawn,
  context = args.join(' '),
  signal = null,
  timeoutMs = GIT_BOOTSTRAP_DEFAULT_TIMEOUT_MS,
  input = null,
  onStdoutChunk = null,
} = {}) {
  if (signal?.aborted) throw gitReadError('git_read_cancelled', `${context} cancelled.`);
  const child = gitSpawner('git', ['-C', cwd, ...args], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: gitEnvironment(),
  });

  let timedOut = false;
  let cancelled = false;
  let outputBytes = 0;
  const stdout = [];
  const stderr = [];
  let rejectTermination;
  const termination = new Promise((_, reject) => { rejectTermination = reject; });
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const onAbort = () => {
    cancelled = true;
    kill();
    rejectTermination(gitReadError('git_read_cancelled', `${context} cancelled.`));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
    rejectTermination(gitReadError('git_read_timeout', `${context} timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();

  const exit = new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (code, childSignal) => resolveExit({ code, childSignal }));
  });
  const consumeStdout = (async () => {
    let chunksSinceYield = 0;
    for await (const chunk of child.stdout) {
      outputBytes += chunk.length;
      if (outputBytes > 128 * 1024 * 1024) {
        kill();
        throw gitReadError('git_read_failed', `${context} exceeded the output limit.`);
      }
      if (onStdoutChunk) onStdoutChunk(chunk);
      else stdout.push(chunk);
      chunksSinceYield += 1;
      if (chunksSinceYield >= 16) {
        chunksSinceYield = 0;
        await yieldToEventLoop();
      }
    }
  })();
  const consumeStderr = (async () => {
    for await (const chunk of child.stderr) stderr.push(chunk);
  })();

  let stdinError = null;
  child.stdin.once('error', (error) => { stdinError = error; });
  if (input === null) child.stdin.end();
  else child.stdin.end(input);

  let result;
  try {
    [result] = await Promise.race([
      Promise.all([exit, consumeStdout, consumeStderr]),
      termination,
    ]);
  } catch (error) {
    kill();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (timedOut) throw gitReadError('git_read_timeout', `${context} timed out after ${timeoutMs}ms.`);
  if (cancelled || signal?.aborted) throw gitReadError('git_read_cancelled', `${context} cancelled.`);
  if (Number(result?.code) !== 0) {
    let detail = '';
    try { detail = decodeUtf8(Buffer.concat(stderr), `${context} stderr`).trim(); } catch { /* use generic error */ }
    throw gitReadError('git_read_failed', `${context} failed${detail ? `: ${detail}` : '.'}`);
  }
  if (stdinError) throw gitReadError('git_read_failed', `${context} input failed: ${stdinError.message}`);
  return Buffer.concat(stdout);
}

function createNulTokenParser(onToken) {
  let pending = Buffer.alloc(0);
  return {
    write(chunk) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let delimiter;
      while ((delimiter = pending.indexOf(0)) !== -1) {
        onToken(pending.subarray(0, delimiter));
        pending = pending.subarray(delimiter + 1);
      }
    },
    end(context) {
      if (pending.length) throw new Error(`${context} ended without a NUL terminator.`);
    },
  };
}

function normalizePathPrefix(repoRoot, projectPath) {
  const raw = physicalRelativePath(repoRoot, projectPath);
  if (raw === null) throw new Error('Registered project path is outside its git repository root.');
  if (raw === '') return '.';
  return raw.split(sep).join('/').replace(/^\.\//, '') || '.';
}

export function parseNativeGitSubject(subject) {
  const match = NATIVE_SUBJECT_RE.exec(String(subject ?? ''));
  if (!match) return null;
  const promptNumber = Number(match[2]);
  if (!Number.isSafeInteger(promptNumber) || promptNumber < 1 || promptNumber >= Number.MAX_SAFE_INTEGER) return null;
  return { projectLabel: match[1], promptNumber, description: match[3] };
}

export function isOrbitAutoGitSubject(subject) {
  return ORBIT_AUTO_SUBJECT_RE.test(String(subject ?? ''));
}

function inferForeignCategory(subject) {
  return CONVENTIONAL_SUBJECT_RE.exec(subject)?.[1]?.toLowerCase() || null;
}

function committedTimezone(committedAt) {
  if (/Z$/i.test(committedAt)) return 'Z';
  return /[+-]\d{2}:\d{2}$/.exec(committedAt)?.[0] || null;
}

function stableSamples(entries, maxSamples) {
  return [...entries]
    .sort((left, right) => String(left.hash || '').localeCompare(String(right.hash || '')) || left.position - right.position)
    .slice(0, maxSamples)
    .map((entry) => {
      if (!Array.isArray(entry.files) || entry.files.length <= 20) return entry;
      return { ...entry, files: entry.files.slice(0, 20), filesTruncated: entry.files.length - 20 };
    });
}

function nativeGapDiagnostics(nativeEntries) {
  const numbers = [...new Set(nativeEntries.map((entry) => entry.importedPromptNumber))].sort((a, b) => a - b);
  if (numbers.length < 2) return {
    span: numbers.length ? [numbers[0], numbers[0]] : null,
    gapCount: 0,
    gaps: [],
    truncated: false,
  };
  const maxGapSamples = 100;
  const gaps = [];
  let gapCount = 0;
  for (let index = 1; index < numbers.length; index += 1) {
    const firstMissing = numbers[index - 1] + 1;
    const lastMissing = numbers[index] - 1;
    if (firstMissing > lastMissing) continue;
    gapCount += lastMissing - firstMissing + 1;
    for (let number = firstMissing; number <= lastMissing && gaps.length < maxGapSamples; number += 1) {
      gaps.push(number);
    }
  }
  return {
    span: [numbers[0], numbers.at(-1)],
    gapCount,
    gaps,
    truncated: gapCount > gaps.length,
  };
}

function parseCommitFacts(buffer, expectedHash) {
  const text = decodeUtf8(buffer, `commit ${expectedHash} metadata`).replace(/[\r\n]+$/, '');
  const fields = text.split('\0');
  if (fields.length !== 4) throw new Error('malformed git metadata output');
  const [hash, parentsText, committedAt, subject] = fields;
  if (!FULL_HASH_RE.test(hash) || hash !== expectedHash) throw new Error('missing or malformed full commit hash');
  if (!committedAt || Number.isNaN(Date.parse(committedAt))) throw new Error('missing or malformed commit timestamp');
  const committedTz = committedTimezone(committedAt);
  if (!committedTz) throw new Error('missing commit timezone');
  if (!subject.trim()) throw new Error('missing commit subject');
  const parentHashes = parentsText.trim() ? parentsText.trim().split(/\s+/) : [];
  if (parentHashes.some((parent) => !FULL_HASH_RE.test(parent))) throw new Error('malformed merge-parent data');
  return { hash, parentHashes, committedAt, committedTz, subject };
}

function parseFileList(buffer, hash) {
  const text = decodeUtf8(buffer, `commit ${hash} file list`);
  if (!text) return [];
  return [...new Set(text.split('\0').filter(Boolean).map((file) => file.replace(/\\/g, '/')))]
    .sort((left, right) => left.localeCompare(right));
}

function gitFailureResult(error, details = {}) {
  const errorCode = ['git_read_timeout', 'git_read_cancelled'].includes(error?.code)
    ? error.code
    : 'git_read_failed';
  return { outcome: 'error', error: errorCode, message: error.message, ...details };
}

function nulTerminatedBuffers(buffers) {
  if (!buffers.length) return Buffer.alloc(0);
  return Buffer.concat(buffers.flatMap((buffer) => [buffer, Buffer.from([0])]));
}

async function readBatchedMetadata(repoRoot, head, pathPrefix, options) {
  const records = [];
  let fields = [];
  const parser = createNulTokenParser((token) => {
    fields.push(token);
    if (fields.length === 4) {
      const record = nulTerminatedBuffers(fields);
      records.push(record.subarray(0, record.length - 1));
      fields = [];
    }
  });
  await runGit(repoRoot, [
    'log', '--full-history', '--reverse', '--topo-order', '--no-show-signature', '-z',
    '--format=%H%x00%P%x00%cI%x00%s', head, '--', pathPrefix,
  ], {
    ...options,
    context: 'git batched metadata read',
    onStdoutChunk: (chunk) => parser.write(chunk),
  });
  parser.end('git batched metadata read');
  if (fields.length) throw new Error('git batched metadata output was malformed.');
  return records;
}

async function readBatchedFileLists(repoRoot, hashes, pathPrefix, options) {
  const filesByHash = new Map(hashes.map((hash) => [hash, []]));
  if (!hashes.length) return filesByHash;
  const hashSet = new Set(hashes);
  let currentHash = null;
  let status = null;
  let expectedPaths = 0;
  let paths = [];
  const parser = createNulTokenParser((token) => {
    if (expectedPaths > 0) {
      paths.push(token);
      expectedPaths -= 1;
      if (expectedPaths === 0) {
        filesByHash.get(currentHash).push(status === 'R' || status === 'C' ? paths.at(-1) : paths[0]);
        status = null;
        paths = [];
      }
      return;
    }

    const value = decodeUtf8(token, 'git batched file-list control token');
    const normalizedHash = value.toLowerCase();
    if (FULL_HASH_RE.test(normalizedHash) && hashSet.has(normalizedHash)) {
      currentHash = normalizedHash;
      return;
    }
    if (!currentHash) throw new Error('git batched file-list output was missing a commit identity.');
    const statusMatch = /^([A-Z])[0-9]*$/.exec(value);
    if (!statusMatch) throw new Error(`git batched file-list output had malformed status '${value}'.`);
    status = statusMatch[1];
    expectedPaths = status === 'R' || status === 'C' ? 2 : 1;
  });
  await runGit(repoRoot, [
    'diff-tree', '--stdin', '--root', '-m', '--name-status', '-r', '-z', '-M', '--', pathPrefix,
  ], {
    ...options,
    context: 'git batched file-list read',
    input: `${hashes.join('\n')}\n`,
    onStdoutChunk: (chunk) => parser.write(chunk),
  });
  parser.end('git batched file-list read');
  if (expectedPaths !== 0 || status !== null) throw new Error('git batched file-list output ended mid-record.');
  return filesByHash;
}

export async function readGitHistory({
  repoPath,
  gitSpawner = spawn,
  maxSamples = 5,
  maxCommits = null,
  timeoutMs = GIT_BOOTSTRAP_DEFAULT_TIMEOUT_MS,
  signal = null,
} = {}) {
  const projectPath = resolve(requiredText(repoPath, 'repoPath'));
  const configuredTimeout = Number(timeoutMs);
  const effectiveTimeoutMs = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : GIT_BOOTSTRAP_DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + effectiveTimeoutMs;
  const gitOptions = (context) => ({
    gitSpawner,
    context,
    signal,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });
  let repoRoot;
  try {
    repoRoot = resolve(decodeUtf8(
      await runGit(projectPath, ['rev-parse', '--show-toplevel'], gitOptions('git repository discovery')),
      'git repository root',
    ).trim());
  } catch (error) {
    return gitFailureResult(error);
  }

  let pathPrefix;
  try {
    pathPrefix = normalizePathPrefix(repoRoot, projectPath);
  } catch (error) {
    return gitFailureResult(error);
  }

  let head;
  try {
    const allCountText = decodeUtf8(
      await runGit(repoRoot, ['rev-list', '--all', '--count'], gitOptions('git commit count')),
      'git commit count',
    ).trim();
    const allCount = Number(allCountText);
    if (!Number.isSafeInteger(allCount) || allCount < 0) throw new Error('git commit count was malformed');
    if (allCount === 0) {
      return {
        outcome: 'empty_repository',
        repoRoot,
        pathPrefix,
        head: null,
        commitCount: 0,
        counts: { native: 0, foreign: 0, excludedAuto: 0, unparseable: 0 },
        message: 'Not much history here — nothing to build',
        action: 'Skip history setup',
      };
    }
    head = decodeUtf8(
      await runGit(repoRoot, ['rev-parse', 'HEAD'], gitOptions('git HEAD read')),
      'git HEAD',
    ).trim().toLowerCase();
    if (!FULL_HASH_RE.test(head)) throw new Error('git HEAD was missing or malformed');
  } catch (error) {
    return gitFailureResult(error, { repoRoot, pathPrefix });
  }

  let commitCount;
  try {
    const countText = decodeUtf8(await runGit(repoRoot, [
      'rev-list', '--full-history', '--topo-order', '--count', head, '--', pathPrefix,
    ], gitOptions('git path-filtered commit count')), 'git path-filtered commit count').trim();
    commitCount = Number(countText);
    if (!Number.isSafeInteger(commitCount) || commitCount < 0) throw new Error('git path-filtered commit count was malformed');
  } catch (error) {
    return gitFailureResult(error, { repoRoot, pathPrefix, head });
  }

  const configuredMax = maxCommits === null || maxCommits === undefined ? null : Number(maxCommits);
  const effectiveMax = configuredMax !== null && Number.isSafeInteger(configuredMax) && configuredMax >= 0
    ? configuredMax
    : null;
  if (effectiveMax !== null && commitCount > effectiveMax) {
    return {
      outcome: 'too_large',
      error: 'git_history_too_large',
      repoRoot,
      pathPrefix,
      head,
      commitCount,
      limit: effectiveMax,
      counts: null,
      message: `This repo has ${commitCount} commits in the project path, above the dry-run limit of ${effectiveMax}.`,
      action: 'Skip history setup',
    };
  }

  let metadataRecords;
  let hashLines;
  let fileBuffersByHash;
  try {
    metadataRecords = await readBatchedMetadata(repoRoot, head, pathPrefix, gitOptions('git batched metadata read'));
    hashLines = metadataRecords.map((record) => {
      const delimiter = record.indexOf(0);
      return decodeUtf8(record.subarray(0, delimiter), 'git commit identity').trim().toLowerCase();
    });
    if (hashLines.length !== commitCount) {
      throw new Error(`git history changed during read (counted ${commitCount}, read ${hashLines.length}).`);
    }
    fileBuffersByHash = await readBatchedFileLists(
      repoRoot,
      hashLines.filter((hash) => FULL_HASH_RE.test(hash)),
      pathPrefix,
      gitOptions('git batched file-list read'),
    );
  } catch (error) {
    return gitFailureResult(error, { repoRoot, pathPrefix, head, commitCount });
  }

  const native = [];
  const foreign = [];
  const excludedAuto = [];
  const unparseable = [];
  const currentHashes = new Set();

  for (let position = 0; position < hashLines.length; position += 1) {
    const expectedHash = hashLines[position];
    if (!FULL_HASH_RE.test(expectedHash)) {
      unparseable.push({ position, hash: expectedHash || null, reason: 'malformed commit identity in git history output' });
      continue;
    }
    currentHashes.add(expectedHash);
    try {
      const facts = parseCommitFacts(metadataRecords[position], expectedHash);
      const files = parseFileList(nulTerminatedBuffers(fileBuffersByHash.get(expectedHash) || []), expectedHash);
      const base = {
        hash: facts.hash,
        position,
        subject: facts.subject,
        committedAt: facts.committedAt,
        committedTz: facts.committedTz,
        parentHashes: facts.parentHashes,
        files,
        pathPrefix,
      };
      if (isOrbitAutoGitSubject(facts.subject)) {
        excludedAuto.push(base);
        continue;
      }
      const nativeSubject = parseNativeGitSubject(facts.subject);
      if (nativeSubject) {
        native.push({
          ...base,
          parseKind: 'native-format',
          importedPromptNumber: nativeSubject.promptNumber,
          description: nativeSubject.description,
          projectLabel: nativeSubject.projectLabel,
          inferredCategory: null,
        });
      } else {
        foreign.push({
          ...base,
          parseKind: 'foreign-format',
          importedPromptNumber: null,
          description: facts.subject,
          inferredCategory: inferForeignCategory(facts.subject),
        });
      }
    } catch (error) {
      unparseable.push({ position, hash: expectedHash, reason: error.message });
    }
  }

  const counts = {
    native: native.length,
    foreign: foreign.length,
    excludedAuto: excludedAuto.length,
    unparseable: unparseable.length,
  };
  const readableCount = counts.native + counts.foreign;
  const message = commitCount <= 3
    ? 'Not much history here — nothing to build'
    : `This repo has ${commitCount} commits. Build a history from them?`;
  return {
    outcome: 'ok',
    repoRoot,
    pathPrefix,
    head,
    commitCount,
    counts,
    ratio: `${counts.native} of ${readableCount} commits use Orbit's format and can be recovered; ${counts.foreign} use another format and will appear as history from git.`,
    message,
    action: commitCount <= 3 ? 'Skip history setup' : null,
    mergeHandling: 'Merge-parent hashes are preserved; changed paths are flattened and de-duplicated across parents.',
    nativeGapDiagnostics: nativeGapDiagnostics(native),
    samples: {
      native: stableSamples(native, maxSamples),
      foreign: stableSamples(foreign, maxSamples),
      excludedAuto: stableSamples(excludedAuto, maxSamples),
      unparseable: stableSamples(unparseable, maxSamples),
    },
    entries: [...native, ...foreign].sort((left, right) => left.position - right.position),
    currentHashes,
  };
}

export function ensureGitBootstrapAttestationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_bootstrap_attestations (
      token TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      head TEXT NOT NULL,
      path_prefix TEXT NOT NULL,
      parser_version TEXT NOT NULL,
      commit_count INTEGER NOT NULL CHECK (commit_count >= 0),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      requester_identity TEXT NOT NULL,
      consumed_at TEXT,
      dry_run_evidence_json TEXT NOT NULL DEFAULT '{}'
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_git_bootstrap_attestation_project
      ON git_bootstrap_attestations(project, head, path_prefix, parser_version);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(git_bootstrap_attestations)').all()
    .map((column) => column.name));
  if (!columns.has('dry_run_evidence_json')) {
    db.exec("ALTER TABLE git_bootstrap_attestations ADD COLUMN dry_run_evidence_json TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_bootstrap_runs (
      bootstrap_run_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      parser_version TEXT NOT NULL,
      source_head TEXT NOT NULL,
      verification_status TEXT NOT NULL
        CHECK (verification_status IN ('passed', 'unverified')),
      dry_run_evidence_json TEXT NOT NULL,
      persisted_entry_count INTEGER NOT NULL CHECK (persisted_entry_count >= 0),
      unparseable_count INTEGER NOT NULL CHECK (unparseable_count >= 0),
      entry_hashes_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_git_bootstrap_runs_project
      ON git_bootstrap_runs(project, source_head, parser_version);
  `);
}

function createAttestation(db, history, project, requesterIdentity, nowDate, tokenTtlMs) {
  ensureGitBootstrapAttestationSchema(db);
  const token = randomUUID();
  const createdAt = nowDate.toISOString();
  const expiresAt = new Date(nowDate.getTime() + tokenTtlMs).toISOString();
  const requester = requiredText(requesterIdentity || 'local', 'requesterIdentity');
  db.prepare(`
    INSERT INTO git_bootstrap_attestations (
      token, project, head, path_prefix, parser_version, commit_count,
      created_at, expires_at, requester_identity, consumed_at, dry_run_evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    token, project, history.head, history.pathPrefix, GIT_BOOTSTRAP_PARSER_VERSION,
    history.commitCount, createdAt, expiresAt, requester,
    JSON.stringify({
      outcome: history.outcome,
      HEAD: history.head,
      path_prefix: history.pathPrefix,
      commit_count: history.commitCount,
      counts: history.counts,
      candidate_hashes: history.entries.map((entry) => entry.hash),
      unparseable_hashes: history.samples?.unparseable?.map((entry) => entry.hash) || [],
    }),
  );
  return {
    token,
    project,
    HEAD: history.head,
    path_prefix: history.pathPrefix,
    parser_version: GIT_BOOTSTRAP_PARSER_VERSION,
    commit_count: history.commitCount,
    created_at: createdAt,
    expires_at: expiresAt,
    requester_identity: requester,
  };
}

export function getGitBootstrapRun(db, bootstrapRunId) {
  ensureGitBootstrapAttestationSchema(db);
  return db.prepare('SELECT * FROM git_bootstrap_runs WHERE bootstrap_run_id = ?')
    .get(requiredText(bootstrapRunId, 'bootstrapRunId')) || null;
}

function validateAttestation(db, token, history, project, requesterIdentity, nowDate) {
  ensureGitBootstrapAttestationSchema(db);
  const value = requiredText(token, 'dryRunToken');
  const row = db.prepare('SELECT * FROM git_bootstrap_attestations WHERE token = ?').get(value);
  if (!row) throw new Error('dry-run attestation token is missing or unknown. Run dryRun first.');
  if (row.consumed_at) throw new Error('dry-run attestation token has already been used. Run dryRun again.');
  if (Date.parse(row.expires_at) <= nowDate.getTime()) throw new Error('dry-run attestation token has expired. Run dryRun again.');
  if (row.project !== project) throw new Error('dry-run attestation project changed. Run dryRun again.');
  if (row.head !== history.head) throw new Error('dry-run attestation is stale because HEAD changed. Run dryRun again.');
  if (row.path_prefix !== history.pathPrefix) throw new Error('dry-run attestation is stale because the project path changed. Run dryRun again.');
  if (row.parser_version !== GIT_BOOTSTRAP_PARSER_VERSION) throw new Error('dry-run attestation is stale because the parser version changed. Run dryRun again.');
  if (Number(row.commit_count) !== history.commitCount) throw new Error('dry-run attestation is stale because the commit set changed. Run dryRun again.');
  if (row.requester_identity !== requiredText(requesterIdentity || 'local', 'requesterIdentity')) {
    throw new Error('dry-run attestation belongs to a different requester. Run dryRun again.');
  }
  return row;
}

function readCompletionSourceCount(db, project) {
  let count = 0;
  for (const table of ['prompts', 'completion_registrations']) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (exists) count += Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project = ?`).get(project)?.count || 0);
  }
  return count;
}

function activeQueueCount(db, project) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prompts'").get();
  if (!exists) return 0;
  return Number(db.prepare(`
    SELECT COUNT(*) AS count FROM prompts
     WHERE project = ? AND status IN (${ACTIVE_COUNTER_BLOCKING_STATUSES.map(() => '?').join(', ')})
  `).get(project, ...ACTIVE_COUNTER_BLOCKING_STATUSES)?.count || 0);
}

function publicEntrySample(entry) {
  const shortHash = entry.hash.slice(0, 7);
  return {
    source: 'git-import',
    source_commit_hash: entry.hash,
    parse_kind: entry.parseKind,
    label: 'From git history',
    detail: entry.parseKind === 'native-format'
      ? `Historical commit · referenced prompt #${entry.importedPromptNumber}`
      : `reconstructed from commit ${shortHash}; not completed through Orbit.`,
    subject: entry.subject,
    ...(entry.parseKind === 'native-format' ? { referenced_prompt_number: entry.importedPromptNumber } : {}),
  };
}

function baseResponse(history) {
  return {
    outcome: history.outcome,
    parser_version: GIT_BOOTSTRAP_PARSER_VERSION,
    HEAD: history.head,
    path_prefix: history.pathPrefix,
    commit_count: history.commitCount,
    counts: history.counts,
    ratio: history.ratio,
    message: history.message,
    action: history.action,
    merge_handling: history.mergeHandling,
    native_gap_diagnostics: history.nativeGapDiagnostics,
    samples: history.samples,
  };
}

// ── #8560 — history import for ordinary repositories ──────────────────────
// `mode: 'history'` reads the newest commits of the project's checked-out
// branch (no Orbit commit convention required) into the same
// git_import_entries store, with author name, a scrubbed body excerpt and the
// changed paths. It never touches the prompt counter, never creates a
// completion, and only reads the repository. Already imported commits are
// skipped, so a rerun imports only what is new.
export const GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS = 2_000;
export const GIT_HISTORY_IMPORT_HARD_MAX_COMMITS = 20_000;
export const GIT_HISTORY_IMPORT_MAX_FILES_PER_COMMIT = 50;
export const GIT_HISTORY_IMPORT_BODY_EXCERPT_CHARS = 600;
export const GIT_HISTORY_IMPORT_SOURCE = 'git-history-import';
const GIT_HISTORY_IMPORT_BATCH_SIZE = 100;
const GIT_HISTORY_IMPORT_STEP_TIMEOUT_MS = 120_000;
const GIT_HISTORY_IMPORT_FIELDS = 6;
const BOT_AUTHOR_RE = /(?:\[bot\]$|^dependabot\b|^renovate\b|^github-actions\b|^greenkeeper\b|^snyk-bot\b)/i;
const BODY_TRAILER_RE = /^(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|cc):/i;
const activeGitHistoryImports = new Map();

export function scrubImportedCommitText(value) {
  if (value == null) return value;
  let text = String(value);
  try { text = redactVaultSecrets(text); } catch { /* the vault cache may be empty in this process */ }
  return scrubText(redact(text));
}

function importedBodyExcerpt(body) {
  const lines = String(body || '').replace(/\r\n?/g, '\n').split('\n')
    .filter((line) => !BODY_TRAILER_RE.test(line.trim()));
  const text = scrubImportedCommitText(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim());
  if (!text) return null;
  const max = GIT_HISTORY_IMPORT_BODY_EXCERPT_CHARS;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function boundedImportCount(value, fallback) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) return fallback;
  return Math.min(number, GIT_HISTORY_IMPORT_HARD_MAX_COMMITS);
}

function optionalSinceDays(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function ensureGitHistoryImportStateSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_history_import_state (
      project TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      source_head TEXT,
      path_prefix TEXT,
      commits_in_path INTEGER,
      commits_considered INTEGER NOT NULL DEFAULT 0,
      commits_processed INTEGER NOT NULL DEFAULT 0,
      imported_last_run INTEGER NOT NULL DEFAULT 0,
      older_not_imported INTEGER NOT NULL DEFAULT 0,
      skipped_json TEXT NOT NULL DEFAULT '{}',
      max_commits INTEGER,
      since_days INTEGER,
      error TEXT,
      started_at TEXT,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    ) WITHOUT ROWID;
  `);
}

function writeGitHistoryImportState(db, project, fields, nowIso) {
  ensureGitHistoryImportStateSchema(db);
  const current = db.prepare('SELECT * FROM git_history_import_state WHERE project = ?').get(project) || {};
  const next = { ...current, ...fields, project, updated_at: nowIso };
  db.prepare(`
    INSERT INTO git_history_import_state (
      project, status, source_head, path_prefix, commits_in_path, commits_considered,
      commits_processed, imported_last_run, older_not_imported, skipped_json,
      max_commits, since_days, error, started_at, updated_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET
      status = excluded.status, source_head = excluded.source_head, path_prefix = excluded.path_prefix,
      commits_in_path = excluded.commits_in_path, commits_considered = excluded.commits_considered,
      commits_processed = excluded.commits_processed, imported_last_run = excluded.imported_last_run,
      older_not_imported = excluded.older_not_imported, skipped_json = excluded.skipped_json,
      max_commits = excluded.max_commits, since_days = excluded.since_days, error = excluded.error,
      started_at = excluded.started_at, updated_at = excluded.updated_at, finished_at = excluded.finished_at
  `).run(
    project, next.status || 'idle', next.source_head ?? null, next.path_prefix ?? null,
    next.commits_in_path ?? null, Number(next.commits_considered || 0), Number(next.commits_processed || 0),
    Number(next.imported_last_run || 0), Number(next.older_not_imported || 0),
    typeof next.skipped_json === 'string' ? next.skipped_json : JSON.stringify(next.skipped_json || {}),
    next.max_commits ?? null, next.since_days ?? null, next.error ?? null,
    next.started_at ?? null, nowIso, next.finished_at ?? null,
  );
}

function importedCommitTotal(db, project) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'git_import_entries'").get();
  if (!exists) return 0;
  return Number(db.prepare("SELECT COUNT(*) AS count FROM git_import_entries WHERE project = ? AND record_type = 'git-derived'")
    .get(project)?.count || 0);
}

const formatCount = (value) => Number(value || 0).toLocaleString('en-US');

/** Plain-language status line shown in the first-run panel and returned to agents. */
export function describeGitHistoryImportStatus(status) {
  if (!status || !status.status || status.status === 'idle') {
    return 'Git history has not been imported for this project yet.';
  }
  if (status.status === 'running') {
    const total = Number(status.commits_considered || 0);
    return total > 0
      ? `Importing history: ${formatCount(status.commits_processed)} of ${formatCount(total)} commits`
      : 'Importing history: reading the git log…';
  }
  if (status.status === 'not_git') return 'This folder is not a git repository, so there is no history to import.';
  if (status.status === 'empty') return 'This folder has no commits yet, so there is no history to import.';
  if (status.status === 'error') return `History import stopped: ${String(status.error || 'git could not be read.')}`;
  const total = Number(status.imported_total || 0);
  const added = Number(status.imported_last_run || 0);
  const older = Number(status.older_not_imported || 0);
  const olderText = older > 0 ? ` ${formatCount(older)} older commits were left out by the import limit.` : '';
  if (added === 0 && total > 0) return `History is up to date: ${formatCount(total)} commits imported from git, nothing new.${olderText}`;
  if (total === 0) return 'No commits needed importing (only merges or automated commits were found).';
  return `Imported ${formatCount(added)} commits from git.${olderText}`;
}

export function getGitHistoryImportStatus(db, project) {
  const slug = requiredText(project, 'project').toLowerCase();
  ensureGitHistoryImportStateSchema(db);
  const row = db.prepare('SELECT * FROM git_history_import_state WHERE project = ?').get(slug) || null;
  let skipped = {};
  try { skipped = JSON.parse(row?.skipped_json || '{}'); } catch { skipped = {}; }
  const status = {
    project: slug,
    status: row?.status || 'idle',
    running: activeGitHistoryImports.has(slug),
    source_head: row?.source_head ?? null,
    commits_in_path: row?.commits_in_path ?? null,
    commits_considered: Number(row?.commits_considered || 0),
    commits_processed: Number(row?.commits_processed || 0),
    imported_last_run: Number(row?.imported_last_run || 0),
    imported_total: importedCommitTotal(db, slug),
    older_not_imported: Number(row?.older_not_imported || 0),
    skipped,
    max_commits: row?.max_commits ?? null,
    since_days: row?.since_days ?? null,
    error: row?.error ?? null,
    started_at: row?.started_at ?? null,
    updated_at: row?.updated_at ?? null,
    finished_at: row?.finished_at ?? null,
  };
  // A row left "running" by a process that stopped mid-import is resumable:
  // the next run skips every commit that already landed.
  if (status.status === 'running' && !status.running) status.status = 'interrupted';
  status.text = status.status === 'interrupted'
    ? `History import was interrupted after ${formatCount(status.commits_processed)} of ${formatCount(status.commits_considered)} commits. Run it again to continue; commits already imported are kept.`
    : describeGitHistoryImportStatus(status);
  return status;
}

async function readNewestCommitsForImport(repoRoot, head, pathPrefix, { maxCommits, sinceDays, options }) {
  const commits = [];
  let fields = [];
  const parser = createNulTokenParser((token) => {
    fields.push(token);
    if (fields.length === GIT_HISTORY_IMPORT_FIELDS) {
      commits.push(fields);
      fields = [];
    }
  });
  await runGit(repoRoot, [
    'log', '--no-show-signature', '-z', `--max-count=${maxCommits}`,
    ...(sinceDays ? [`--since=${sinceDays}.days.ago`] : []),
    '--format=%H%x00%P%x00%cI%x00%an%x00%s%x00%b', head, '--', pathPrefix,
  ], {
    ...options,
    context: 'git history import read',
    onStdoutChunk: (chunk) => parser.write(chunk),
  });
  parser.end('git history import read');
  if (fields.length) throw new Error('git history import output was malformed.');
  return commits;
}

function parseImportCommit(tokens) {
  const [hashRaw, parentsRaw, committedAtRaw, authorRaw, subjectRaw, bodyRaw] = tokens.map((token, index) => (
    decodeUtf8(token, `git history import field ${index + 1}`)
  ));
  const hash = hashRaw.trim().toLowerCase();
  if (!FULL_HASH_RE.test(hash)) throw new Error('missing or malformed full commit hash');
  const committedAt = committedAtRaw.trim();
  if (!committedAt || Number.isNaN(Date.parse(committedAt))) throw new Error('missing or malformed commit timestamp');
  const committedTz = committedTimezone(committedAt);
  if (!committedTz) throw new Error('missing commit timezone');
  const subject = subjectRaw.trim();
  if (!subject) throw new Error('missing commit subject');
  const parentHashes = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/).map((parent) => parent.toLowerCase()) : [];
  if (parentHashes.some((parent) => !FULL_HASH_RE.test(parent))) throw new Error('malformed merge-parent data');
  return {
    hash,
    parentHashes,
    committedAt,
    committedTz,
    authorName: authorRaw.trim().slice(0, 120) || null,
    subject,
    body: bodyRaw,
  };
}

/**
 * Import (or, with dryRun, preview) the newest commits of a registered
 * project's git history. Writes only Orbit's own database.
 */
export async function importGitHistory({
  db,
  config,
  project,
  dryRun = false,
  maxCommits,
  sinceDays,
  gitSpawner = spawn,
  gitTimeoutMs,
  signal = null,
  now = () => new Date(),
  batchSize = GIT_HISTORY_IMPORT_BATCH_SIZE,
  onProgress = null,
} = {}) {
  if (!db) throw new Error('db is required.');
  if (!config?.projects) throw new Error('config.projects is required.');
  const projectSlug = requiredText(project, 'project').toLowerCase();
  const projectConfig = config.projects[projectSlug];
  if (!projectConfig) throw new Error(`Project '${projectSlug}' not found.`);
  if (!projectConfig.path) throw new Error(`Project '${projectSlug}' has no path configured.`);
  const limit = boundedImportCount(maxCommits ?? config.settings?.gitHistoryImportMaxCommits, GIT_HISTORY_IMPORT_DEFAULT_MAX_COMMITS);
  const windowDays = optionalSinceDays(sinceDays ?? config.settings?.gitHistoryImportSinceDays);
  const stepTimeout = Number(gitTimeoutMs ?? config.settings?.gitHistoryImportGitTimeoutMs);
  const timeoutMs = Number.isSafeInteger(stepTimeout) && stepTimeout > 0 ? stepTimeout : GIT_HISTORY_IMPORT_STEP_TIMEOUT_MS;
  const gitOptions = (context) => ({ gitSpawner, context, signal, timeoutMs });
  const iso = () => {
    const date = now();
    return (date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()).toISOString();
  };
  const limits = {
    max_commits: limit,
    since_days: windowDays,
    max_files_per_commit: GIT_HISTORY_IMPORT_MAX_FILES_PER_COMMIT,
    body_excerpt_chars: GIT_HISTORY_IMPORT_BODY_EXCERPT_CHARS,
  };
  const base = {
    mode: 'history',
    project: projectSlug,
    dry_run: dryRun === true,
    limits,
    counter_update: 'unchanged-history-mode',
  };
  const record = (fields) => { if (!dryRun) writeGitHistoryImportState(db, projectSlug, fields, iso()); };
  record({
    status: 'running', started_at: iso(), finished_at: null, error: null,
    commits_considered: 0, commits_processed: 0, imported_last_run: 0, older_not_imported: 0,
    skipped_json: '{}', max_commits: limit, since_days: windowDays,
  });

  const fail = (status, error, extra = {}) => {
    const message = String(error?.message || error || '');
    record({ status, error: status === 'error' ? message : null, finished_at: iso() });
    return {
      ...base,
      ...extra,
      outcome: status === 'error' ? 'error' : status,
      ...(status === 'error' ? { error: error?.code || 'git_read_failed', message } : {}),
      writes: { git_import_entries: 0, counter: false, repository: false },
      text: describeGitHistoryImportStatus({ status, error: message }),
    };
  };

  let repoRoot;
  try {
    repoRoot = resolve(decodeUtf8(
      await runGit(resolve(projectConfig.path), ['rev-parse', '--show-toplevel'], gitOptions('git repository discovery')),
      'git repository root',
    ).trim());
  } catch (error) {
    return fail('not_git', error);
  }
  let pathPrefix;
  let head;
  let commitsInPath;
  try {
    pathPrefix = normalizePathPrefix(repoRoot, resolve(projectConfig.path));
    let headText = '';
    try {
      headText = decodeUtf8(await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], gitOptions('git HEAD read')), 'git HEAD').trim();
    } catch {
      headText = '';
    }
    if (!headText) return fail('empty', 'no commits', { HEAD: null, path_prefix: pathPrefix });
    head = headText.toLowerCase();
    if (!FULL_HASH_RE.test(head)) throw new Error('git HEAD was missing or malformed');
    commitsInPath = Number(decodeUtf8(await runGit(repoRoot, [
      'rev-list', '--count', ...(windowDays ? [`--since=${windowDays}.days.ago`] : []), head, '--', pathPrefix,
    ], gitOptions('git commit count')), 'git commit count').trim());
    if (!Number.isSafeInteger(commitsInPath) || commitsInPath < 0) throw new Error('git commit count was malformed');
  } catch (error) {
    return fail('error', error);
  }

  let rawCommits;
  try {
    rawCommits = await readNewestCommitsForImport(repoRoot, head, pathPrefix, {
      maxCommits: limit, sinceDays: windowDays, options: gitOptions('git history import read'),
    });
  } catch (error) {
    return fail('error', error);
  }

  ensureGitImportEntrySchema(db);
  const existing = new Set(db.prepare(`
    SELECT source_commit_hash FROM git_import_entries WHERE project = ? AND record_type = 'git-derived'
  `).all(projectSlug).map((row) => row.source_commit_hash));
  const skipped = { merge: 0, automated: 0, bot: 0, unparseable: 0 };
  const candidates = [];
  let alreadyImported = 0;
  for (let index = 0; index < rawCommits.length; index += 1) {
    let commit;
    try {
      commit = parseImportCommit(rawCommits[index]);
    } catch {
      skipped.unparseable += 1;
      continue;
    }
    if (commit.parentHashes.length > 1) { skipped.merge += 1; continue; }
    if (isOrbitAutoGitSubject(commit.subject)) { skipped.automated += 1; continue; }
    if (commit.authorName && BOT_AUTHOR_RE.test(commit.authorName)) { skipped.bot += 1; continue; }
    if (existing.has(commit.hash)) { alreadyImported += 1; continue; }
    // Newest-first read; the position approximates oldest-first order in the path.
    candidates.push({ ...commit, position: Math.max(0, commitsInPath - 1 - index) });
  }
  const olderNotImported = Math.max(0, commitsInPath - rawCommits.length);
  record({
    source_head: head, path_prefix: pathPrefix, commits_in_path: commitsInPath,
    commits_considered: candidates.length, older_not_imported: olderNotImported,
    skipped_json: JSON.stringify(skipped),
  });

  const summary = {
    ...base,
    HEAD: head,
    path_prefix: pathPrefix,
    commits_in_path: commitsInPath,
    commits_read: rawCommits.length,
    already_imported: alreadyImported,
    skipped,
    older_not_imported: olderNotImported,
  };
  if (dryRun) {
    return {
      ...summary,
      outcome: 'ok',
      would_import: candidates.length,
      samples: candidates.slice(0, 5).map((commit) => ({
        commit: commit.hash,
        committed_at: commit.committedAt,
        author: commit.authorName ? scrubImportedCommitText(commit.authorName) : null,
        subject: scrubImportedCommitText(commit.subject),
      })),
      writes: { git_import_entries: 0, counter: false, repository: false },
      text: candidates.length
        ? `${formatCount(candidates.length)} commits would be imported from git.`
        : 'Nothing new to import from git.',
    };
  }

  const size = Number.isSafeInteger(Number(batchSize)) && Number(batchSize) > 0 ? Number(batchSize) : GIT_HISTORY_IMPORT_BATCH_SIZE;
  let imported = 0;
  let processed = 0;
  try {
    for (let offset = 0; offset < candidates.length; offset += size) {
      if (signal?.aborted) throw gitReadError('git_read_cancelled', 'git history import cancelled.');
      const batch = candidates.slice(offset, offset + size);
      const filesByHash = await readBatchedFileLists(
        repoRoot, batch.map((commit) => commit.hash), pathPrefix, gitOptions('git history import file lists'),
      );
      const observedAt = iso();
      const write = db.transaction(() => {
        let written = 0;
        for (const commit of batch) {
          const files = parseFileList(nulTerminatedBuffers(filesByHash.get(commit.hash) || []), commit.hash);
          const subject = scrubImportedCommitText(commit.subject).trim() || '(no subject)';
          const nativeSubject = parseNativeGitSubject(commit.subject);
          upsertGitImportEntry(db, {
            project: projectSlug,
            parseKind: nativeSubject ? 'native-format' : 'foreign-format',
            sourceCommitHash: commit.hash,
            topologicalPosition: commit.position,
            importedPromptNumber: nativeSubject ? nativeSubject.promptNumber : null,
            description: (nativeSubject && scrubImportedCommitText(nativeSubject.description).trim()) || subject,
            subject,
            committedAt: commit.committedAt,
            committedTz: commit.committedTz,
            pathPrefix,
            parentHashes: commit.parentHashes,
            files: files.slice(0, GIT_HISTORY_IMPORT_MAX_FILES_PER_COMMIT),
            filesTotal: files.length,
            inferredCategory: inferForeignCategory(commit.subject),
            authorName: commit.authorName ? scrubImportedCommitText(commit.authorName) : null,
            bodyExcerpt: importedBodyExcerpt(commit.body),
            importSource: GIT_HISTORY_IMPORT_SOURCE,
            bootstrapRunId: null,
            sourceCommitState: 'present',
            lastSeenAt: observedAt,
          });
          written += 1;
        }
        return written;
      });
      imported += write.immediate();
      processed += batch.length;
      record({ commits_processed: processed, imported_last_run: imported });
      if (typeof onProgress === 'function') {
        try { onProgress({ processed, total: candidates.length, imported }); } catch { /* progress is advisory */ }
      }
      await yieldToEventLoop();
    }
  } catch (error) {
    const result = fail('error', error, { ...summary, imported, commits_processed: processed });
    return { ...result, writes: { git_import_entries: imported, counter: false, repository: false } };
  }
  record({ status: 'done', commits_processed: processed, imported_last_run: imported, finished_at: iso(), error: null });
  const status = getGitHistoryImportStatus(db, projectSlug);
  return {
    ...summary,
    outcome: 'ok',
    imported,
    imported_total: status.imported_total,
    writes: { git_import_entries: imported, counter: false, repository: false },
    text: describeGitHistoryImportStatus({ ...status, status: 'done', imported_last_run: imported }),
  };
}

/**
 * Start a history import in the background (one per project). Returns at
 * once with the current status; a second call while one runs joins it.
 */
export function startGitHistoryImport({ db, config, project, log = null, ...options } = {}) {
  if (!db) throw new Error('db is required.');
  const slug = requiredText(project, 'project').toLowerCase();
  if (!config?.projects?.[slug]) throw new Error(`Project '${slug}' not found.`);
  if (activeGitHistoryImports.has(slug)) {
    return { started: false, alreadyRunning: true, status: getGitHistoryImportStatus(db, slug), promise: activeGitHistoryImports.get(slug) };
  }
  const promise = (async () => {
    // Let the caller's request finish before the first git read starts.
    await yieldToEventLoop();
    return importGitHistory({ db, config, project: slug, ...options });
  })()
    .then((result) => {
      if (typeof log === 'function') log(`[git-history-import] ${slug}: ${result?.text || result?.outcome}`);
      return result;
    })
    .catch((error) => {
      const message = String(error?.message || error);
      if (typeof log === 'function') log(`[git-history-import] ${slug} failed: ${message}`);
      try {
        const at = new Date().toISOString();
        writeGitHistoryImportState(db, slug, { status: 'error', error: message, finished_at: at }, at);
      } catch { /* the database may be closed */ }
      return { outcome: 'error', mode: 'history', project: slug, error: message };
    })
    .finally(() => { activeGitHistoryImports.delete(slug); });
  activeGitHistoryImports.set(slug, promise);
  const status = getGitHistoryImportStatus(db, slug);
  return { started: true, alreadyRunning: false, status: { ...status, running: true }, promise };
}

export async function bootstrapProjectFromGit({
  db,
  config,
  project,
  dryRun = false,
  dryRunToken = null,
  requesterIdentity = 'local',
  saveConfig: saveConfigFn,
  now = () => new Date(),
  tokenThreshold,
  tokenTtlMs = GIT_BOOTSTRAP_TOKEN_TTL_MS,
  gitSpawner = spawn,
  gitTimeoutMs,
  dryRunMaxCommits,
  signal = null,
  established = false,
  maxSamples = 5,
  mode = 'convention',
  maxCommits,
  sinceDays,
} = {}) {
  if (!db) throw new Error('db is required.');
  // #8560 — ordinary repositories: import history without the Orbit commit
  // convention, the prompt counter, or a dry-run token.
  if (String(mode || 'convention').toLowerCase() === 'history') {
    return importGitHistory({
      db, config, project, dryRun: dryRun === true, maxCommits, sinceDays, gitSpawner, gitTimeoutMs, signal, now,
    });
  }
  if (!config?.projects) throw new Error('config.projects is required.');
  const projectSlug = requiredText(project, 'project').toLowerCase();
  const projectConfig = config.projects[projectSlug];
  if (!projectConfig) throw new Error(`Project '${projectSlug}' not found.`);
  if (!projectConfig.path) throw new Error(`Project '${projectSlug}' has no path configured.`);
  const configuredDryRunMax = Number(
    dryRunMaxCommits ?? config.settings?.gitBootstrapDryRunMaxCommits,
  );
  const dryRunCommitLimit = Number.isSafeInteger(configuredDryRunMax) && configuredDryRunMax >= 0
    ? configuredDryRunMax
    : GIT_BOOTSTRAP_DEFAULT_DRY_RUN_MAX_COMMITS;
  const configuredGitTimeout = Number(gitTimeoutMs ?? config.settings?.gitBootstrapGitTimeoutMs);
  const effectiveGitTimeoutMs = Number.isSafeInteger(configuredGitTimeout) && configuredGitTimeout > 0
    ? configuredGitTimeout
    : GIT_BOOTSTRAP_DEFAULT_TIMEOUT_MS;
  const history = await readGitHistory({
    repoPath: projectConfig.path,
    gitSpawner,
    maxSamples,
    maxCommits: dryRun ? dryRunCommitLimit : null,
    timeoutMs: effectiveGitTimeoutMs,
    signal,
  });
  if (history.outcome === 'error') return history;
  if (history.outcome === 'too_large') {
    return {
      ...baseResponse(history),
      error: history.error,
      limit: history.limit,
      dry_run: true,
      writes: { git_import_entries: 0, counter: false, attestation: 0 },
    };
  }
  if (history.outcome === 'empty_repository') return { ...baseResponse(history), counter_update: 'unchanged-empty-repository' };

  const nowDate = now();
  if (!(nowDate instanceof Date) || Number.isNaN(nowDate.getTime())) throw new Error('now() must return a valid Date.');
  ensureGitBootstrapAttestationSchema(db);
  ensureGitImportEntrySchema(db);

  if (dryRun) {
    const attestation = createAttestation(db, history, projectSlug, requesterIdentity, nowDate, tokenTtlMs);
    return {
      ...baseResponse(history),
      dry_run: true,
      writes: { git_import_entries: 0, counter: false, attestation: 1 },
      attestation,
      derived_samples: history.entries.slice(0, maxSamples).map(publicEntrySample),
    };
  }

  const configuredThreshold = Number(tokenThreshold ?? config.settings?.gitBootstrapDryRunCommitThreshold);
  const threshold = Number.isSafeInteger(configuredThreshold) && configuredThreshold >= 0
    ? configuredThreshold
    : GIT_BOOTSTRAP_DEFAULT_TOKEN_THRESHOLD;
  let attestation = null;
  if (history.commitCount > threshold) {
    attestation = validateAttestation(db, dryRunToken, history, projectSlug, requesterIdentity, nowDate);
  } else if (dryRunToken) {
    attestation = validateAttestation(db, dryRunToken, history, projectSlug, requesterIdentity, nowDate);
  }

  const rawCurrent = projectConfig.nextPromptNumber;
  const currentNext = Number.isSafeInteger(Number(rawCurrent)) && Number(rawCurrent) > 0 ? Number(rawCurrent) : null;
  if (currentNext === null && established && readCompletionSourceCount(db, projectSlug) === 0) {
    return {
      outcome: 'integrity_error',
      error: 'established_project_history_empty',
      message: 'Established project has no readable prompt counter or completion source; bootstrap refused to infer an empty state.',
      counter_update: 'unchanged-integrity-error',
    };
  }

  const observedAt = nowDate.toISOString();
  const bootstrapRunId = randomUUID();
  const importedNativeNumbers = history.entries
    .filter((entry) => entry.parseKind === 'native-format')
    .map((entry) => entry.importedPromptNumber);
  const highestImportedNativeNumber = importedNativeNumbers.length ? Math.max(...importedNativeNumbers) : null;
  const proposedNext = highestImportedNativeNumber === null
    ? currentNext
    : Math.max(currentNext || 1, highestImportedNativeNumber + 1);
  const previousCounter = projectConfig.nextPromptNumber;

  const execute = db.transaction(() => {
    for (const entry of history.entries) {
      upsertGitImportEntry(db, {
        project: projectSlug,
        parseKind: entry.parseKind,
        sourceCommitHash: entry.hash,
        topologicalPosition: entry.position,
        importedPromptNumber: entry.importedPromptNumber,
        description: entry.description,
        subject: entry.subject,
        committedAt: entry.committedAt,
        committedTz: entry.committedTz,
        pathPrefix: entry.pathPrefix,
        parentHashes: entry.parentHashes,
        files: entry.files,
        inferredCategory: entry.inferredCategory,
        bootstrapRunId,
        sourceCommitState: 'present',
        lastSeenAt: observedAt,
      });
    }
    const missing = reconcileMissingGitImportEntries(db, projectSlug, history.currentHashes, observedAt);
    const verificationStatus = attestation ? 'passed' : 'unverified';
    const dryRunEvidence = attestation
      ? JSON.parse(attestation.dry_run_evidence_json || '{}')
      : { outcome: 'not_provided', reason: 'dry-run attestation was not supplied' };
    db.prepare(`
      INSERT INTO git_bootstrap_runs (
        bootstrap_run_id, project, parser_version, source_head,
        verification_status, dry_run_evidence_json, persisted_entry_count,
        unparseable_count, entry_hashes_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      bootstrapRunId,
      projectSlug,
      GIT_BOOTSTRAP_PARSER_VERSION,
      history.head,
      verificationStatus,
      JSON.stringify(dryRunEvidence),
      history.entries.length,
      history.counts.unparseable,
      JSON.stringify(history.entries.map((entry) => entry.hash)),
      observedAt,
    );

    let counterUpdate = 'unchanged-no-native-commits';
    let counterChanged = false;
    const active = activeQueueCount(db, projectSlug);
    if (highestImportedNativeNumber !== null) {
      if (active > 0) {
        counterUpdate = 'blocked-active-queue';
      } else if (proposedNext > (currentNext || 0)) {
        // This re-check is immediately adjacent to the mutation while BEGIN IMMEDIATE
        // holds the queue write lock, so no enqueue can open a race window.
        if (activeQueueCount(db, projectSlug) > 0) {
          counterUpdate = 'blocked-active-queue';
        } else {
          projectConfig.nextPromptNumber = proposedNext;
          try {
            if (typeof saveConfigFn !== 'function') throw new Error('saveConfig is required for a counter raise.');
            saveConfigFn(config);
          } catch (error) {
            projectConfig.nextPromptNumber = previousCounter;
            throw error;
          }
          counterUpdate = 'raised';
          counterChanged = true;
        }
      } else {
        counterUpdate = 'unchanged-already-higher';
      }
    }
    if (attestation) {
      db.prepare('UPDATE git_bootstrap_attestations SET consumed_at = ? WHERE token = ?').run(observedAt, attestation.token);
    }
    return { missing, active, counterUpdate, counterChanged };
  });

  let mutation;
  try {
    mutation = execute.immediate();
  } catch (error) {
    projectConfig.nextPromptNumber = previousCounter;
    throw error;
  }
  const persistedEntries = listGitImportEntries(db, projectSlug);
  return {
    ...baseResponse(history),
    dry_run: false,
    persisted: history.entries.length,
    persistence_complete: true,
    missing_from_current_history: mutation.missing,
    counter_update: mutation.counterUpdate,
    counter_before: currentNext,
    counter_after: mutation.counterChanged ? proposedNext : currentNext,
    active_queue_items: mutation.active,
    message: `${history.counts.native} recovered, ${history.counts.unparseable} couldn't be read — view samples.`,
    derived_samples: history.entries.slice(0, maxSamples).map(publicEntrySample),
    stored_entry_count: persistedEntries.length,
    run_record: {
      bootstrap_run_id: bootstrapRunId,
      parser_version: GIT_BOOTSTRAP_PARSER_VERSION,
      source_HEAD: history.head,
      verification_status: attestation ? 'passed' : 'unverified',
      dry_run_evidence: attestation ? JSON.parse(attestation.dry_run_evidence_json || '{}') : null,
      persisted_entry_count: history.entries.length,
      unparseable_count: history.counts.unparseable,
    },
  };
}
