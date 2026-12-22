import { randomUUID } from 'node:crypto';
import {
  chmod,
  appendFile,
  lstat,
  mkdtemp,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { runGitInWorker } from './git-executor.js';
import {
  inspectProjectGitCandidate,
  normalizeGitPathBytes,
  projectPathFromBytes,
} from './project-git-path-policy.js';
import { CREDENTIAL_BEARING_PROJECT_PATHS } from './project-credential-guard.js';

export const ORBIT_INITIAL_COMMIT_MESSAGE = 'Initial commit — created by Orbit';
// These files are written by Orbit while a new project is registered. Some
// installations intentionally keep the Codex managed-state marker in
// .git/info/exclude during normal operation, so first-commit staging must name
// this ownership set explicitly instead of relying solely on --others.
export const ORBIT_INITIAL_COMMIT_REQUIRED_PATHS = Object.freeze([
  'ORBIT.md',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'COMPLETION_LOG.md',
  'context/workflow.md',
  '.claude/settings.json',
  '.gitignore',
  '.codex/orbit-mcp-managed.json',
]);

export async function configureUserGitIdentity(projectRoot, { name, email, confirmed } = {}, { runGit = runGitInWorker } = {}) {
  if (confirmed !== true || typeof name !== 'string' || typeof email !== 'string'
      || !name.trim() || !/^[^\s<>@]+@[^\s<>@]+$/.test(email.trim()) || /[\r\n\0]/.test(name + email)) {
    throw new Error('Enter your Git name and email, then click Save Git identity and retry.');
  }
  for (const [key, value] of [['user.name', name.trim()], ['user.email', email.trim()]]) {
    const result = await runGit(projectRoot, ['config', '--global', key, value], {
      env: baseGitEnvironment(), encoding: 'utf8', label: 'project-git-identity',
    });
    if (result.status !== 0) throw new Error(`Git could not save ${key}. Check that your global Git configuration is writable.`);
  }
}
export const ORBIT_GIT_OPERATION_DEADLINE_MS = 30_000;
export const ORBIT_GIT_MAX_CANDIDATES = 20_000;
export const ORBIT_GIT_MAX_PATH_BYTES = 16 * 1024 * 1024;
export const ORBIT_MANAGED_GITIGNORE_PATTERNS = Object.freeze([
  ...CREDENTIAL_BEARING_PROJECT_PATHS.map(path => `/${path.replace(/\/+$/, '')}${path.endsWith('/') ? '/' : ''}`),
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  'node_modules/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  'coverage/',
  '.cache/',
  'target/',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.db',
  '*.sqlite',
  '*.sqlite3',
  '.aws/',
  '.azure/',
  '.gcloud/',
  '.kube/',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

function baseGitEnvironment() {
  const environment = { ...process.env };
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) {
    delete environment[key];
  }
  return environment;
}

function splitNulBytes(value) {
  if (!Buffer.isBuffer(value)) throw new TypeError('Git path output must be a Buffer');
  const paths = [];
  let start = 0;
  for (let end = value.indexOf(0, start); end !== -1; end = value.indexOf(0, start)) {
    if (end > start) paths.push(value.subarray(start, end));
    start = end + 1;
  }
  if (start !== value.length) throw new Error('Git path output was not NUL terminated');
  return paths;
}

function unionPaths(groups) {
  const paths = [];
  const seen = new Map();
  let totalBytes = 0;
  for (const group of groups) {
    for (const rawPath of group) {
      const path = normalizeGitPathBytes(rawPath);
      let fingerprint = 2166136261;
      for (const byte of path) {
        fingerprint ^= byte;
        fingerprint = Math.imul(fingerprint, 16777619) >>> 0;
      }
      const bucket = seen.get(fingerprint) || [];
      if (bucket.some(existing => existing.equals(path))) continue;
      bucket.push(path);
      seen.set(fingerprint, bucket);
      paths.push(path);
      totalBytes += path.length;
      if (paths.length > ORBIT_GIT_MAX_CANDIDATES || totalBytes > ORBIT_GIT_MAX_PATH_BYTES) {
        return { bounded: false, paths: [], totalBytes };
      }
    }
  }
  return { bounded: true, paths, totalBytes };
}

async function readOptionalFile(path) {
  try {
    return { exists: true, bytes: await readFile(path) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, bytes: null };
    throw error;
  }
}

function sameSnapshot(left, right) {
  if (left.exists !== right.exists) return false;
  if (!left.exists) return true;
  return left.bytes.equals(right.bytes);
}

function tempIsOutsideProject(projectRoot, tempRoot) {
  const rel = relative(resolve(projectRoot), resolve(tempRoot));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? false : true;
}

async function privateMode(path, mode) {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
}

export async function mergeOrbitManagedGitignore(projectRoot) {
  const gitignorePath = join(projectRoot, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(gitignorePath, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const existingRules = new Set(existing.split(/\r?\n/).map(line => line.trim()));
  const missing = ORBIT_MANAGED_GITIGNORE_PATTERNS.filter(pattern => !existingRules.has(pattern));
  if (missing.length === 0) return { added: [], created: existing.length === 0 };
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const heading = '# Orbit-managed local credentials, generated data, and machine files';
  const content = `${prefix}${heading}\n${missing.join('\n')}\n`;
  await appendFile(gitignorePath, content, { encoding: 'utf8', mode: 0o644 });
  return { added: missing, created: existing.length === 0 };
}

function timeoutResult(stage) {
  return {
    state: stage === 'init' ? 'failed' : 'initialized_uncommitted',
    initSucceeded: stage === 'init' ? false : true,
    initialCommitSucceeded: false,
    failureStage: stage === 'init' ? 'init_transient' : 'stage_timeout',
    failureReason: stage === 'init'
      ? 'Git initialization timed out.'
      : 'Git staging exceeded the operation deadline.',
    setupRetryable: true,
  };
}

function failureResult(failureStage, failureReason, {
  state = 'initialized_uncommitted',
  initSucceeded = true,
  retryable = true,
} = {}) {
  return {
    state,
    initSucceeded,
    initialCommitSucceeded: false,
    failureStage,
    failureReason,
    setupRetryable: retryable,
  };
}

function isTimeout(value) {
  return value?.error?.code === 'ETIMEDOUT' || value?.code === 'ETIMEDOUT';
}

function initFailure(result) {
  const diagnostic = `${result?.error?.code || ''} ${result?.stderr || ''}`.toLowerCase();
  const transient = isTimeout(result)
    || ['eacces', 'eperm', 'ebusy'].some(code => diagnostic.includes(code))
    || ['lock', 'permission denied', 'access is denied', 'antivirus'].some(text => diagnostic.includes(text));
  return failureResult(
    transient ? 'init_transient' : 'init',
    transient ? 'Git initialization was temporarily blocked.' : 'Git initialization could not be completed.',
    { state: 'failed', initSucceeded: false, retryable: transient },
  );
}

function commitFailure(result) {
  const diagnostic = `${result?.stderr || ''}`.toLowerCase();
  const identity = diagnostic.includes('author identity unknown')
    || diagnostic.includes('unable to auto-detect email address')
    || diagnostic.includes('please tell me who you are');
  return failureResult(
    identity ? 'commit_identity' : 'commit',
    identity ? 'Git author identity is not configured.' : 'The initial Git commit could not be completed.',
  );
}

function remainingTimeout(deadlineAt, commandTimeout = 10_000) {
  return Math.max(0, Math.min(commandTimeout, deadlineAt - Date.now()));
}

async function withinOperationDeadline(promise, deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    const error = new Error('Git setup operation deadline exceeded');
    error.code = 'ETIMEDOUT';
    throw error;
  }
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Git setup operation deadline exceeded');
          error.code = 'ETIMEDOUT';
          reject(error);
        }, remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runBounded(runGit, projectRoot, args, {
  deadlineAt,
  environment,
  encoding = 'utf8',
  maxBuffer,
  commandTimeout,
}) {
  const timeout = remainingTimeout(deadlineAt, commandTimeout);
  if (timeout <= 0) {
    return { status: -1, stdout: encoding === 'buffer' ? Buffer.alloc(0) : '', stderr: '', error: { code: 'ETIMEDOUT' } };
  }
  try {
    return await runGit(projectRoot, args, {
      env: environment,
      encoding,
      maxBuffer,
      timeout,
      label: 'project-git-initializer',
    });
  } catch (error) {
    return {
      status: -1,
      stdout: encoding === 'buffer' ? Buffer.alloc(0) : '',
      stderr: '',
      error: { code: error?.code || null, message: error?.message || 'Git command failed.' },
    };
  }
}

async function enumerate(runGit, projectRoot, args, context) {
  const result = await runBounded(runGit, projectRoot, args, {
    ...context,
    encoding: 'buffer',
    maxBuffer: ORBIT_GIT_MAX_PATH_BYTES + ORBIT_GIT_MAX_CANDIDATES + 1,
  });
  if (result.status !== 0) return { ok: false, result, paths: [] };
  return { ok: true, result, paths: splitNulBytes(result.stdout) };
}

function appendPathComponent(path, component) {
  return path.length === 0
    ? Buffer.from(component)
    : Buffer.concat([path, Buffer.from('/'), Buffer.from(component)]);
}

async function isNestedRepositoryPath(projectRoot, pathBytes, lstatPath = lstat) {
  const path = normalizeGitPathBytes(pathBytes);
  const parts = [];
  let start = 0;
  for (let index = 0; index <= path.length; index += 1) {
    if (index === path.length || path[index] === 0x2f) {
      if (index > start) parts.push(path.subarray(start, index));
      start = index + 1;
    }
  }
  let prefix = Buffer.alloc(0);
  for (const part of parts) {
    prefix = prefix.length === 0 ? Buffer.from(part) : Buffer.concat([prefix, Buffer.from('/'), part]);
    try {
      await lstatPath(projectPathFromBytes(projectRoot, appendPathComponent(prefix, '.git')));
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
  }
  return false;
}

async function gatePaths(projectRoot, paths, dependencies, deadlineAt) {
  const stageable = [];
  for (const path of paths) {
    if (Date.now() >= deadlineAt) return { unsafe: false, timedOut: true, category: null, paths: [] };
    let nested;
    let verdict;
    try {
      nested = await withinOperationDeadline(
        isNestedRepositoryPath(projectRoot, path, dependencies.lstatPath),
        deadlineAt,
      );
      if (nested) continue;
      verdict = await withinOperationDeadline(
        inspectProjectGitCandidate(projectRoot, path, dependencies),
        deadlineAt,
      );
    } catch (error) {
      if (error?.code === 'ETIMEDOUT') {
        return { unsafe: false, timedOut: true, category: null, paths: [] };
      }
      throw error;
    }
    if (verdict.unsafe) return { unsafe: true, category: verdict.category, paths: [] };
    stageable.push(path);
  }
  return { unsafe: false, timedOut: false, category: null, paths: stageable };
}

function pathspecBytes(paths) {
  return Buffer.concat(paths.flatMap(path => [path, Buffer.from([0])]));
}

function stripCommitMessageTerminator(value) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === 0x0a || value[end - 1] === 0x0d)) end -= 1;
  return value.subarray(0, end);
}

export async function readOrbitHeadProof(projectRoot, {
  runGit = runGitInWorker,
  deadlineAt = Date.now() + 10_000,
} = {}) {
  const environment = baseGitEnvironment();
  const command = (args, options = {}) => runBounded(runGit, projectRoot, args, {
    deadlineAt,
    environment,
    ...options,
  });
  const [sha, tree, parents, timestamp, message, branch] = await Promise.all([
    command(['rev-parse', '--verify', 'HEAD']),
    command(['rev-parse', 'HEAD^{tree}']),
    command(['rev-list', '--parents', '-n', '1', 'HEAD']),
    command(['show', '-s', '--format=%ct', 'HEAD']),
    command(['show', '-s', '--format=%B', 'HEAD'], { encoding: 'buffer', maxBuffer: 1024 * 1024 }),
    command(['symbolic-ref', '--short', 'HEAD']),
  ]);
  if ([sha, tree, parents, timestamp, message].some(result => result.status !== 0)) {
    return { exists: false, proven: false };
  }
  const parentTokens = parents.stdout.trim().split(/\s+/);
  const messageBytes = stripCommitMessageTerminator(message.stdout);
  return {
    exists: true,
    sha: sha.stdout.trim(),
    treeHash: tree.stdout.trim(),
    root: parentTokens.length === 1,
    messageMatches: messageBytes.equals(Buffer.from(ORBIT_INITIAL_COMMIT_MESSAGE, 'utf8')),
    committedAtMs: Number(timestamp.stdout.trim()) * 1000,
    branch: branch.status === 0 ? branch.stdout.trim() || null : null,
  };
}

export async function gitCommitExists(projectRoot, sha, {
  runGit = runGitInWorker,
  deadlineAt = Date.now() + 5_000,
} = {}) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(sha)) return false;
  const result = await runBounded(runGit, projectRoot, ['cat-file', '-e', `${sha}^{commit}`], {
    deadlineAt,
    environment: baseGitEnvironment(),
  });
  return result.status === 0;
}

export function orbitHeadMatchesAttempt(proof, gitState) {
  if (!proof?.exists || !proof.root || !proof.messageMatches) return false;
  if (gitState?.provenance !== 'orbit_init' || !gitState?.setupAttemptId) return false;
  const started = Date.parse(gitState.attemptStartedAt || '');
  const ended = Date.parse(gitState.attemptWindowEnd || '');
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return false;
  if (proof.committedAtMs < started - 999 || proof.committedAtMs > ended + 999) return false;
  return !gitState.initialCommitTreeHash || proof.treeHash === gitState.initialCommitTreeHash;
}

export function createOrbitGitAttempt({
  now = Date.now(),
  operationDeadlineMs = ORBIT_GIT_OPERATION_DEADLINE_MS,
} = {}) {
  return {
    setupAttemptId: randomUUID(),
    attemptStartedAt: new Date(now).toISOString(),
    attemptWindowEnd: new Date(now + operationDeadlineMs + 60_000).toISOString(),
  };
}

export async function initializeProjectGit(projectRoot, {
  runGit = runGitInWorker,
  retry = false,
  seedTreeHash = null,
  operationDeadlineMs = ORBIT_GIT_OPERATION_DEADLINE_MS,
  onPreparedTreeHash = async () => {},
  mergeGitignore = mergeOrbitManagedGitignore,
  beforeStage = async () => {},
  afterStage = async () => {},
  lstatPath = lstat,
  readlinkPath = readlink,
  requiredPaths = [],
} = {}) {
  const deadlineAt = Date.now() + operationDeadlineMs;
  const root = resolve(projectRoot);
  const normalIndexPath = join(root, '.git', 'index');
  const normalIndexBefore = await withinOperationDeadline(readOptionalFile(normalIndexPath), deadlineAt);
  let normalIndexExpected = normalIndexBefore;
  const baseEnvironment = baseGitEnvironment();
  let tempRoot = null;
  let result;

  try {
    const init = await runBounded(runGit, root, ['init'], {
      deadlineAt,
      environment: baseEnvironment,
    });
    if (init.status !== 0) {
      result = isTimeout(init) ? timeoutResult('init') : initFailure(init);
      return result;
    }

    try {
      await withinOperationDeadline(Promise.resolve(mergeGitignore(root)), deadlineAt);
    } catch {
      result = failureResult('gitignore_write', 'Orbit could not update the project ignore rules.');
      return result;
    }

    tempRoot = await withinOperationDeadline(mkdtemp(join(tmpdir(), 'orbit-git-init-')), deadlineAt);
    if (!tempIsOutsideProject(root, tempRoot)) {
      result = failureResult('stage', 'Orbit could not create an isolated Git index.');
      return result;
    }
    await privateMode(tempRoot, 0o700);
    const tempIndexPath = join(tempRoot, 'index');
    const pathspecPath = join(tempRoot, 'paths.nul');
    const isolatedEnvironment = { ...baseEnvironment, GIT_INDEX_FILE: tempIndexPath };

    const validSeedTreeHash = typeof seedTreeHash === 'string' && /^[0-9a-f]{40,64}$/i.test(seedTreeHash)
      ? seedTreeHash
      : null;
    const initializeIndex = await runBounded(
      runGit,
      root,
      validSeedTreeHash ? ['read-tree', validSeedTreeHash] : ['read-tree', '--empty'],
      { deadlineAt, environment: isolatedEnvironment },
    );
    if (initializeIndex.status !== 0) {
      const normalBusy = await runBounded(runGit, root, ['diff', '--cached', '--quiet'], {
        deadlineAt,
        environment: baseEnvironment,
      });
      result = normalBusy.status === 1
        ? failureResult('index_busy', 'The normal Git index already contains staged changes.')
        : failureResult(
            isTimeout(initializeIndex) ? 'stage_timeout' : 'stage',
            isTimeout(initializeIndex)
              ? 'Git staging exceeded the operation deadline.'
              : 'Orbit could not create an isolated Git index.',
          );
      return result;
    }
    await privateMode(tempIndexPath, 0o600);

    const enumerationContext = { deadlineAt, environment: isolatedEnvironment };
    // Git's own byte-oriented enumeration defines the boundary: sparse paths
    // absent from the working tree are not invented, empty directories cannot
    // appear, and nested repositories are filtered before pathspec staging.
    const untracked = await enumerate(
      runGit,
      root,
      ['ls-files', '-z', '--others', '--exclude-standard'],
      enumerationContext,
    );
    if (!untracked.ok) {
      result = failureResult(
        isTimeout(untracked.result) ? 'stage_timeout' : 'stage',
        isTimeout(untracked.result) ? 'Git staging exceeded the operation deadline.' : 'Git candidate enumeration failed.',
      );
      return result;
    }
    const groups = [untracked.paths];
    const required = [];
    for (const path of requiredPaths) {
      if (typeof path !== 'string' || !/^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/.test(path)) {
        result = failureResult('managed_files', 'Orbit could not verify the required project files before the initial commit.');
        return result;
      }
      const snapshot = await readOptionalFile(join(root, path));
      if (!snapshot.exists) {
        result = failureResult('managed_files', `Orbit-managed file is missing before the initial commit: ${path}.`);
        return result;
      }
      required.push(Buffer.from(path));
    }
    if (required.length > 0) groups.push(required);
    if (retry) {
      // A recorded pre-commit tree seeds the isolated index, so cached entries
      // and deletions can be retried without consulting or changing user staging.
      const tracked = await enumerate(runGit, root, ['ls-files', '-z', '--cached'], enumerationContext);
      const deleted = await enumerate(runGit, root, ['ls-files', '-z', '--deleted'], enumerationContext);
      if (!tracked.ok || !deleted.ok) {
        const commandResult = !tracked.ok ? tracked.result : deleted.result;
        result = failureResult(
          isTimeout(commandResult) ? 'stage_timeout' : 'stage',
          isTimeout(commandResult) ? 'Git staging exceeded the operation deadline.' : 'Git candidate enumeration failed.',
        );
        return result;
      }
      groups.push(tracked.paths, deleted.paths);
    }
    const candidates = unionPaths(groups);
    if (!candidates.bounded) {
      result = failureResult('stage', 'The project contains too many paths for safe automatic staging.');
      return result;
    }

    const dependencies = { lstatPath, readlinkPath };
    const candidateGate = await gatePaths(root, candidates.paths, dependencies, deadlineAt);
    if (candidateGate.timedOut) {
      result = timeoutResult('stage');
      return result;
    }
    if (candidateGate.unsafe) {
      result = failureResult('secret_gate', 'A candidate path is unsafe for automatic staging.');
      return result;
    }
    if (candidateGate.paths.length > 0) {
      await beforeStage({ projectRoot: root, environment: isolatedEnvironment, candidates: candidateGate.paths });
      try {
        await withinOperationDeadline(
          writeFile(pathspecPath, pathspecBytes(candidateGate.paths), { mode: 0o600 }),
          deadlineAt,
        );
      } catch (error) {
        result = isTimeout(error)
          ? timeoutResult('stage')
          : failureResult('stage', 'Orbit could not write the isolated Git pathspec.');
        return result;
      }
      await privateMode(pathspecPath, 0o600);
      const stage = await runBounded(
        runGit,
        root,
        ['--literal-pathspecs', 'add', '--force', `--pathspec-from-file=${pathspecPath}`, '--pathspec-file-nul'],
        { deadlineAt, environment: isolatedEnvironment },
      );
      if (stage.status !== 0) {
        result = failureResult(
          isTimeout(stage) ? 'stage_timeout' : 'stage',
          isTimeout(stage) ? 'Git staging exceeded the operation deadline.' : 'Git staging failed.',
        );
        return result;
      }
      await afterStage({ projectRoot: root, environment: isolatedEnvironment, candidates: candidateGate.paths, runGit });
    }

    const staged = await enumerate(
      runGit,
      root,
      ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACDMRTUXB'],
      enumerationContext,
    );
    if (!staged.ok) {
      result = failureResult(
        isTimeout(staged.result) ? 'stage_timeout' : 'stage',
        isTimeout(staged.result) ? 'Git staging exceeded the operation deadline.' : 'Staged-path verification failed.',
      );
      return result;
    }
    const stagedGate = await gatePaths(root, staged.paths, dependencies, deadlineAt);
    if (stagedGate.timedOut) {
      result = timeoutResult('stage');
      return result;
    }
    if (stagedGate.unsafe) {
      result = failureResult('secret_gate', 'A staged path is unsafe for the initial commit.');
      return result;
    }
    const stagedPaths = new Set(staged.paths.map(path => path.toString('utf8')));
    const missingRequired = required.map(path => path.toString('utf8')).filter(path => !stagedPaths.has(path));
    if (missingRequired.length > 0) {
      result = failureResult('managed_files', `Orbit-managed files were not staged for the initial commit: ${missingRequired.join(', ')}.`);
      return result;
    }

    const tree = await runBounded(runGit, root, ['write-tree'], {
      deadlineAt,
      environment: isolatedEnvironment,
    });
    if (tree.status !== 0) {
      result = failureResult(isTimeout(tree) ? 'stage_timeout' : 'stage', 'Git could not prepare the initial tree.');
      return result;
    }
    const preparedTreeHash = tree.stdout.trim();
    await withinOperationDeadline(Promise.resolve(onPreparedTreeHash(preparedTreeHash)), deadlineAt);

    for (const key of ['user.name', 'user.email']) {
      const identity = await runBounded(runGit, root, ['config', '--get', key], { deadlineAt, environment: baseEnvironment });
      if (identity.status !== 0 || !String(identity.stdout || '').trim()) {
        result = failureResult('commit_identity', `Git ${key} is not configured.`);
        return result;
      }
    }

    const commit = await runBounded(
      runGit,
      root,
      ['commit', '--allow-empty', '-m', ORBIT_INITIAL_COMMIT_MESSAGE],
      { deadlineAt, environment: isolatedEnvironment },
    );
    if (commit.status !== 0) {
      result = isTimeout(commit)
        ? failureResult('commit', 'The initial Git commit timed out.')
        : commitFailure(commit);
      return result;
    }

    const proof = await readOrbitHeadProof(root, { runGit, deadlineAt });
    if (!proof.exists || !proof.root || !proof.messageMatches || proof.treeHash !== preparedTreeHash) {
      result = failureResult('commit', 'The initial Git commit could not be verified.');
      return result;
    }
    for (const path of required) {
      const tracked = await runBounded(runGit, root, ['cat-file', '-e', `HEAD:${path.toString('utf8')}`], {
        deadlineAt,
        environment: baseEnvironment,
      });
      if (tracked.status !== 0) {
        result = failureResult('managed_files', `Orbit-managed file was not tracked by the initial commit: ${path.toString('utf8')}.`);
        return result;
      }
    }
    // An unborn repository has no operator index to preserve. Populate that
    // empty index from the verified first commit so Git does not report every
    // just-committed file as deleted plus untracked in the new checkout.
    if (!normalIndexBefore.exists) {
      const synchronizeIndex = await runBounded(runGit, root, ['read-tree', 'HEAD'], {
        deadlineAt,
        environment: baseEnvironment,
      });
      if (synchronizeIndex.status !== 0) {
        result = failureResult('managed_files', 'Orbit created the initial commit but could not synchronize the new repository index.');
        return result;
      }
      normalIndexExpected = await readOptionalFile(normalIndexPath);
    }
    result = {
      state: 'initialized_committed',
      initSucceeded: true,
      initialCommitSucceeded: true,
      failureStage: null,
      failureReason: null,
      setupRetryable: false,
      initialCommitSha: proof.sha,
      initialCommitTreeHash: proof.treeHash,
      branch: proof.branch,
      proof,
    };
    return result;
  } finally {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    const normalIndexAfter = await readOptionalFile(normalIndexPath);
    if (!sameSnapshot(normalIndexExpected, normalIndexAfter)) {
      throw new Error('Orbit local Git initialization changed the normal Git index.');
    }
  }
}
