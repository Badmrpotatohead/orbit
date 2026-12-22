import { existsSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { runNativeHarnessCanaryAsync } from './native-harness-runners.js';
import { readGitProbeRuntime } from './git-probe-runtime.js';
import { isValidLocalBranchName } from './worktree-isolation-contracts.js';
import { nativeHttpBrowserCapability, supportedNativeCapability } from './native-verification-contract.js';

function within(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function registeredRepositoryCommonDir(repository) {
  const dotGit = join(repository, '.git');
  if (statSync(dotGit).isDirectory()) return realpathSync.native(dotGit);
  const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
  if (!pointer) throw new Error('registered repository Git pointer missing');
  const gitDir = realpathSync.native(resolve(repository, pointer));
  const commonDir = realpathSync.native(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()));
  const backlink = realpathSync.native(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()));
  if (dirname(gitDir) !== join(commonDir, 'worktrees') || backlink !== dotGit || within(repository, gitDir)) {
    throw new Error('registered repository Git backlink does not match');
  }
  return commonDir;
}

/**
 * The branch Orbit recorded for this run. Antigravity passes
 * runner_launch_claims.execution_branch, a coordinator subtask passes its
 * subtask branch, and every other run passes nothing and gets run/q<row>.
 * The worktree HEAD is not an input.
 */
export function assignedBranchForRun({ executionBranch = null, coordinatorBranch = null, queueRowId = null } = {}) {
  for (const value of [executionBranch, coordinatorBranch]) {
    const text = String(value ?? '').trim().replace(/^refs\/heads\//, '');
    if (text) return text;
  }
  const id = Number(queueRowId);
  return Number.isInteger(id) && id > 0 ? `run/q${id}` : null;
}

function assignedBranchRef({ expectedBranchName, queueRowId }) {
  if (expectedBranchName != null && String(expectedBranchName).trim() !== '') {
    const name = String(expectedBranchName).trim().replace(/^refs\/heads\//, '');
    if (!isValidLocalBranchName(name)) {
      return { ok: false, reason: 'linked-worktree-assigned-branch-name-not-recognized' };
    }
    return { ok: true, ref: `refs/heads/${name}` };
  }
  if (queueRowId != null) {
    const id = Number(queueRowId);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, reason: 'linked-worktree-assigned-branch-name-not-recognized' };
    }
    return { ok: true, ref: `refs/heads/run/q${id}` };
  }
  // A caller that has not named a row still only accepts a concrete run/q ref.
  // Launch passes the recorded branch and does not use this probe fallback.
  return { ok: true, ref: null, pattern: /^refs\/heads\/run\/q\d+$/ };
}

/** Resolve a registered linked worktree without trusting the .git pointer alone. */
export function resolveLinkedWorktreeGitBoundary({ worktreePath, repositoryRoot, projectPath = worktreePath, queueRowId = null, expectedBranchName = null, allowedRepositoryPaths = null }) {
  const assigned = assignedBranchRef({ expectedBranchName, queueRowId });
  if (assigned.ok === false) return assigned;
  try {
    const worktree = realpathSync.native(worktreePath);
    const repository = realpathSync.native(repositoryRoot);
    const project = realpathSync.native(projectPath);
    if (!within(worktree, project)) return { ok: false, reason: 'project-cwd-outside-assigned-worktree' };
    const dotGit = join(worktree, '.git');
    if (!existsSync(dotGit)) return { ok: false, reason: 'worktree-git-metadata-missing' };
    if (!statSync(dotGit).isFile()) {
      return worktree === repository
        ? { ok: true, linked: false, worktree, repository }
        : { ok: false, reason: 'assigned-worktree-is-not-linked-to-repository' };
    }
    const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (!pointer) return { ok: false, reason: 'linked-worktree-gitdir-pointer-missing' };
    const gitDir = realpathSync.native(resolve(worktree, pointer));
    const commonPointer = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    const commonDir = realpathSync.native(resolve(gitDir, commonPointer));
    // A configured canonical checkout can itself be a registered worktree.
    // Validate its backlink too; comparing a .git pointer file to a directory
    // otherwise rejects every correctly linked run beneath that checkout.
    const expectedCommon = registeredRepositoryCommonDir(repository);
    const registeredWorktreeRoot = join(commonDir, 'worktrees');
    const backPointer = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim();
    const backlink = realpathSync.native(resolve(gitDir, backPointer));
    const branch = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim().replace(/^ref: /, '');
    if (worktree === repository || commonDir !== expectedCommon || dirname(gitDir) !== registeredWorktreeRoot
      || dirname(backlink) !== worktree || backlink !== dotGit || within(worktree, gitDir)) {
      return { ok: false, reason: 'linked-worktree-git-metadata-is-not-registered-to-this-repository' };
    }
    const assignedRef = assigned.ref || (assigned.pattern.test(branch) ? branch : null);
    if (!assignedRef || branch !== assignedRef) {
      return { ok: false, reason: 'linked-worktree-run-branch-does-not-match-assignment' };
    }
    const writeRoots = (allowedRepositoryPaths || [relative(worktree, project)]).map(path => {
      const target = resolve(worktree, path);
      if (!within(worktree, target) || String(path).split(/[\\/]/).includes('.git')) throw new Error('Invalid project write scope');
      return target;
    });
    const siblingGitDirs = readdirSync(registeredWorktreeRoot)
      .map(name => join(registeredWorktreeRoot, name)).filter(path => path !== gitDir);
    return { ok: true, linked: true, worktree, project, writeRoots, repository, gitDir, commonDir, branch, assignedBranch: assignedRef, siblingGitDirs };
  } catch (error) {
    return { ok: false, reason: `linked-worktree-git-metadata-unreadable: ${error.message}` };
  }
}

/** Exact paths Git needs for a commit on this run branch. No repository parent is granted. */
export function linkedWorktreeGitPaths(boundary) {
  if (!boundary?.ok || !boundary.linked || !boundary.assignedBranch || boundary.branch !== boundary.assignedBranch) {
    throw new Error('A registered run-branch linked worktree is required');
  }
  const ref = join(boundary.commonDir, ...boundary.branch.split('/'));
  const reflog = join(boundary.commonDir, 'logs', ...boundary.branch.split('/'));
  return {
    read: [
      join(boundary.gitDir, 'HEAD'), join(boundary.gitDir, 'commondir'), join(boundary.gitDir, 'gitdir'),
      join(boundary.commonDir, 'config'), join(boundary.commonDir, 'packed-refs'),
      join(boundary.commonDir, 'HEAD'), ref, reflog,
    ],
    write: [
      join(boundary.gitDir, 'index'), join(boundary.gitDir, 'index.lock'),
      ref, `${ref}.lock`, reflog, `${reflog}.lock`, join(boundary.gitDir, 'logs', 'HEAD'),
      join(boundary.commonDir, 'objects'),
    ],
  };
}

function tomlString(value) { return JSON.stringify(value.replaceAll('\\', '/')); }

export function nodeRuntimePath(env = process.env) {
  const candidates = [
    env.ORBIT_NODE_BIN,
    /^node(?:\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : null,
    ...String(env.PATH || env.Path || '').split(delimiter).filter(Boolean).map(dir => join(dir, process.platform === 'win32' ? 'node.exe' : 'node')),
    process.platform === 'darwin' ? '/opt/homebrew/bin/node' : null,
    process.platform === 'darwin' ? '/usr/local/bin/node' : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const path = realpathSync.native(candidate);
      if (statSync(path).isFile()) return path;
    } catch { /* keep searching */ }
  }
  throw new Error('Orbit could not resolve a Node runtime for the linked Git probe');
}

export function nodeRuntimeReadRoot(runtimePath, platform = process.platform) {
  const runtime = String(runtimePath || '');
  if (platform === 'darwin' && runtime.startsWith('/opt/homebrew/')) return '/opt/homebrew';
  if (platform === 'darwin' && runtime.startsWith('/usr/local/')) return '/usr/local';
  return dirname(dirname(runtime));
}

/**
 * Linked-Git sandbox adapters: the ONE table both the launch decision
 * (linkedGitSandboxAvailability / linkedGitLaunchDecision) and the policy
 * builder (prepareLinkedWorktreeGitPolicy) read. A runner absent from this table,
 * or listed as unavailable on the current platform, has no enforceable boundary.
 *
 * #7887 (27 Sep) refused every such launch ("No linked Git sandbox adapter for
 * <runner>"); Codex, Claude and OpenCode were each refused in turn and patched one
 * runner at a time (29433b70e, 7ed700425, 9bcdc938c). Lacking an adapter now means
 * "launch unsandboxed, as before #7887, and record that posture" for every runner,
 * so a harness added to the registry can never be refused for this reason.
 */
const LINKED_GIT_SANDBOX_ADAPTERS = Object.freeze({
  grok: Object.freeze({
    unavailableOn: Object.freeze({ win32: 'Grok has no native Windows filesystem sandbox' }),
    prepare({ boundary, runner, paths, queueRowId, supplementalReadOnlyDirs, supplementalReadWriteDirs }) {
      const path = join(boundary.project || boundary.worktree, '.grok', 'sandbox.toml');
      if (existsSync(path)) throw new Error(`Grok project sandbox configuration already exists: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      const profile = `orbit-linked-q${Number(queueRowId)}-${randomUUID().replaceAll('-', '')}`;
      // Grok grants directories. Publication needs common metadata (including
      // remote refs and FETCH_HEAD), the own gitdir and run scratch writable.
      // Sibling worktree gitdirs remain kernel-denied.
      const guardBin = join(homedir(), '.local', 'bin');
      const runtimePath = nodeRuntimePath();
      // Homebrew's Node links libraries through opt/ into several Cellar
      // packages. The package tree is read-only and contains executable runtime
      // dependencies; Git and project metadata remain governed separately.
      const runtimeRoot = runtimePath.startsWith(`/opt/homebrew${sep}`)
        ? '/opt/homebrew'
        : dirname(runtimePath);
      const supplemental = supplementalReadOnlyDirs.map(path => {
        if (!isAbsolute(path)) throw new Error(`Grok supplemental read-only path must be absolute: ${path}`);
        const canonical = realpathSync.native(path);
        if (!statSync(canonical).isDirectory()) throw new Error(`Grok supplemental read-only path must be a directory: ${path}`);
        return canonical;
      });
      const supplementalWritable = supplementalReadWriteDirs.map(path => {
        if (!isAbsolute(path)) throw new Error(`Grok supplemental read-write path must be absolute: ${path}`);
        const canonical = realpathSync.native(path);
        if (!statSync(canonical).isDirectory()) throw new Error(`Grok supplemental read-write path must be a directory: ${path}`);
        return canonical;
      });
      const readOnly = [...new Set([
        // A nested module's CWD needs its assigned Git root readable for
        // getcwd/repository discovery. Writes stay limited to writeRoots.
        boundary.worktree,
        runtimeRoot,
        ...(existsSync(guardBin) ? [guardBin] : []),
        ...supplemental,
      ])];
      const readWrite = [
        boundary.commonDir,
        boundary.gitDir,
        ...(boundary.writeRoots || [boundary.worktree]),
        ...supplementalWritable,
      ];
      const body = `[profiles.${profile}]\nextends = "strict"\nrestrict_network = false\nread_only = [${readOnly.map(tomlString).join(', ')}]\nread_write = [${[...new Set(readWrite)].map(tomlString).join(', ')}]\ndeny = [${boundary.siblingGitDirs.map(tomlString).join(', ')}]\n`;
      writeFileSync(path, body, { flag: 'wx' });
      return {
        runner, paths, args: ['--sandbox', profile],
        // Git otherwise tries to stat ~/.gitconfig, which strict mode correctly
        // hides. The metadata probe and task only need repository-local config.
        env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
        cleanup() {
          if (existsSync(path) && readFileSync(path, 'utf8') === body) rmSync(path, { force: true });
          try { rmSync(dirname(path)); } catch { /* pre-existing or non-empty .grok */ }
        },
      };
    },
  }),
  codex: Object.freeze({
    unavailableOn: Object.freeze({}),
    prepare({ boundary, runner, paths, platform, supplementalReadOnlyDirs, supplementalReadWriteDirs, nativeVerification }) {
      // Host tools, dynamic libraries and Git credential configuration must be
      // readable. Filesystem writes remain in the assigned project, Git and run
      // scratch roots; sibling worktree metadata is denied explicitly.
      const supplemental = supplementalReadOnlyDirs.map(path => {
        if (!isAbsolute(path)) throw new Error(`Codex supplemental read-only path must be absolute: ${path}`);
        const canonical = realpathSync.native(path);
        if (!statSync(canonical).isDirectory()) throw new Error(`Codex supplemental read-only path must be a directory: ${path}`);
        return canonical;
      });
      const entries = Object.fromEntries([
        // Read host tools and Git credential configuration; writes remain scoped.
        [':root', nativeVerification ? 'deny' : 'read'],
        ...(nativeVerification ? [[':minimal', 'read'], [':slash_tmp', 'deny'],
          [nodeRuntimeReadRoot(nodeRuntimePath(), platform), 'read'],
          // Official macOS Node22 reads this non-secret default OpenSSL input.
          // #3ffe015c3 scoped host tools but omitted this dependency; allow only
          // the file, replacing per-run config copies without widening /System.
          ...[join(homedir(), '.gitconfig'), '/Library/Developer/CommandLineTools',
            ...(platform === 'darwin' ? ['/System/Library/OpenSSL/openssl.cnf'] : [])]
            .filter(existsSync).map(path => [path, 'read'])] : []),
        [':tmpdir', 'write'],
        ...supplemental.map(path => [path, 'read']),
        [boundary.worktree, 'read'],
        ...(boundary.writeRoots || [boundary.worktree]).map(path => [path, 'write']),
        ...supplementalReadWriteDirs.map(path => [realpathSync.native(path), 'write']),
        // Fetch, merge and push also write FETCH_HEAD, remote refs and locks.
        // The previous commit-only grants could not publish queued work.
        [boundary.commonDir, nativeVerification ? 'read' : 'write'],
        [boundary.gitDir, 'write'],
        ...(nativeVerification ? paths.write.map(path => [path, 'write']) : []),
        ...boundary.siblingGitDirs.map(path => [path, 'deny']),
        ...(nativeVerification ? [[nativeVerification.privateDir, 'deny']] : []),
        ...(nativeVerification ? [[nativeVerification.socketDir, 'read']] : []),
        ...(nativeVerification?.httpSocket ? [[nativeVerification.httpSocket, 'write']] : []),
      ]);
      const filesystem = Object.entries(entries).map(([path, access]) => `${tomlString(path)}=${tomlString(access)}`).join(',');
      const nativeNetwork = nativeVerification
        ? `,domains={},unix_sockets={${nativeVerification.socketPaths.map(path => `${tomlString(path)}="allow"`).join(',')}},allow_local_binding=false,allow_upstream_proxy=false,enable_socks5=false,proxy_url="http://127.0.0.1:0"`
        : '';
      return {
        runner, paths, env: {},
        args: [
          // Extend Codex's built-in workspace profile so the custom filesystem
          // overlay retains the baseline subprocess permissions needed to run
          // Git. A filesystem-only profile can reject spawnSync('git') with
          // EPERM before Git gets a chance to inspect the linked worktree.
          '-c', 'default_permissions="orbit_linked_git"', '-c', `permissions.orbit_linked_git={extends=":workspace",filesystem={${filesystem}},network={enabled=true${nativeNetwork}}}`, '-c', 'approval_policy="never"',
          ...(nativeVerification ? ['-c', 'features.network_proxy=true'] : []),
          '-c', 'shell_environment_policy.inherit="all"',
          // The run passes --ignore-user-config, which also drops the operator's
          // [windows] sandbox setting. Codex 0.159 then rejects every command under
          // a custom permission profile ("blocked by policy") on Windows.
          ...(platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
        ],
        cleanup() {},
      };
    },
  }),
  claude: Object.freeze({
    unavailableOn: Object.freeze({ win32: 'Claude Code sandbox is unavailable on native Windows' }),
    prepare({ boundary, runner, paths, platform, supplementalReadOnlyDirs, supplementalReadWriteDirs }) {
      // Match the publication roots granted by Codex/Grok. Claude's separate
      // read list must include every writable root, notably the run hooks.
      const writable = [boundary.commonDir, boundary.gitDir,
        ...(boundary.writeRoots || [boundary.worktree]), ...supplementalReadWriteDirs];
      const settings = {
        sandbox: {
          enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
          // acceptEdits approves edits only. The sandbox is what makes Bash safe
          // here, so commands inside it must be approved by the sandbox itself.
          // Claude Code 2.1.325 stopped defaulting this to true: every node,
          // cat or report-delivery command then needed an approval that a
          // headless run cannot give, so runs could not deliver their report
          // and the Git preflight failed with approval-required. Linux only
          // for now; macOS keeps Claude Code's own default.
          ...(platform === 'linux' ? { autoAllowBashIfSandboxed: true } : {}),
          // Mac hooks/browser clients call the existing run-owned TCP host.
          // Claude otherwise denies direct localhost connections, unlike the
          // Codex/Grok profiles above. This also permits local verification.
          network: { allowLocalBinding: true },
          filesystem: { allowWrite: writable,
            allowRead: [boundary.worktree, ...paths.read, ...writable, ...supplementalReadOnlyDirs],
            denyRead: [...(supplementalReadOnlyDirs.includes(boundary.repository) ? [] : [boundary.repository]), ...boundary.siblingGitDirs],
            denyWrite: boundary.siblingGitDirs },
        },
        permissions: { defaultMode: 'acceptEdits', blockReadsOutsideWorkingDirectories: true },
      };
      return { runner, paths, env: {}, args: ['--settings', JSON.stringify(settings)], cleanup() {} };
    },
  }),
});

/**
 * Whether a runner can carry the linked-Git sandbox policy on this platform,
 * derived from LINKED_GIT_SANDBOX_ADAPTERS. Unavailable is not "blocked": the run
 * launches the way it did before #7887 and records 'full-access-unsandboxed'.
 */
export function linkedGitSandboxAvailability({ runner, platform = process.platform } = {}) {
  const adapter = Object.hasOwn(LINKED_GIT_SANDBOX_ADAPTERS, runner || '') ? LINKED_GIT_SANDBOX_ADAPTERS[runner] : null;
  const reason = adapter
    ? (adapter.unavailableOn[platform] || null)
    : `${runner || 'The selected runner'} has no linked Git sandbox on any platform`;
  return reason
    ? { available: false, reason, posture: 'full-access-unsandboxed' }
    : { available: true, reason: null, posture: null };
}

/**
 * The launch shape of one run. Only a linked, workspace-only run whose runner
 * has an adapter on this platform is `sandboxed`: it is probed and launched
 * with the same policy args on either the interactive PTY or headless argv.
 * Every other run (including an unsandboxed `gated` one) takes the ordinary
 * PTY decision and permission mode, exactly as before #7889.
 */
export function linkedGitLaunchDecision({ linked, executionBoundary, runner, platform = process.platform } = {}) {
  if (!linked || executionBoundary !== 'workspace-only') return { gated: false, sandboxed: false, availability: null };
  const availability = linkedGitSandboxAvailability({ runner, platform });
  return { gated: true, sandboxed: availability.available, availability };
}

/** The native runner consumes the same policy for the probe and the task launch. */
export function prepareLinkedWorktreeGitPolicy({
  boundary,
  runner,
  queueRowId,
  platform = process.platform,
  supplementalReadOnlyDirs = [],
  supplementalReadWriteDirs = [],
  nativeVerification = null,
}) {
  const runRow = /^refs\/heads\/run\/q(\d+)$/.exec(boundary?.branch || '');
  if (!boundary?.ok || !boundary.linked || boundary.branch !== boundary.assignedBranch
    || (runRow && Number(runRow[1]) !== Number(queueRowId))) {
    throw new Error('Linked Git policy requires the assigned run branch');
  }
  const paths = linkedWorktreeGitPaths(boundary);
  const availability = linkedGitSandboxAvailability({ runner, platform });
  if (!availability.available) throw new Error(availability.reason);
  if (nativeVerification && (platform !== 'darwin' || runner !== 'codex' || !isAbsolute(nativeVerification.privateDir || '')
      || !supportedNativeCapability(nativeVerification)
      || !isAbsolute(nativeVerification.socketDir || '') || nativeVerification.socketPaths?.length !==
        (nativeVerification.kind === 'postgres16-firebase-auth-http-browser' && nativeVerification.version === 2 ? 4
          : nativeVerification.kind === 'postgres16-firebase-auth' ? 3 : 2))) {
    throw new Error('Scoped native verification requires the Mac Codex adapter and an owned private directory');
  }
  if (nativeVerification?.httpSocket && (!nativeHttpBrowserCapability(nativeVerification)
    || nativeVerification.httpSocket !== join(nativeVerification.socketDir, 'http.sock'))) {
    throw new Error('Scoped HTTP verification requires its exact owned native socket');
  }
  if (nativeHttpBrowserCapability(nativeVerification) && JSON.stringify(nativeVerification.socketPaths) !== JSON.stringify(
    ['host.sock', '.s.PGSQL.5432', 'auth.sock', 'http.sock'].map(name => join(nativeVerification.socketDir, name)))) {
    throw new Error('Scoped HTTP verification socket set does not match its native owner');
  }
  return LINKED_GIT_SANDBOX_ADAPTERS[runner].prepare({
    boundary, runner, paths, queueRowId, platform, supplementalReadOnlyDirs, supplementalReadWriteDirs, nativeVerification,
  });
}

/**
 * A runner executes this script INSIDE its real sandbox. All writes are to its
 * assigned index directory, current branch lock, or the repository object store.
 * Fresh unreachable objects and scratch index/locks are removed before success.
 * A host-side file permission check cannot substitute for this probe.
 */
export function writeGitMetadataProbe({ boundary, queueRowId, runner = null, platform = process.platform }) {
  if (!boundary?.ok || !boundary.linked) throw new Error('A registered linked worktree is required');
  const runtimeSources = readGitProbeRuntime();
  const dir = join(boundary.project || boundary.worktree, '.orbit', 'tmp');
  mkdirSync(dir, { recursive: true });
  const name = `git-metadata-probe-${Number(queueRowId)}-${randomUUID()}`;
  const marker = join(dir, `${name}.ok`);
  const scriptPath = join(dir, `${name}.mjs`);
  // The Grok workspace sandbox cannot read Orbit's installed source directory.
  // Carry the same authority into the disposable probe directory, then remove
  // this exact copy with the probe. No separate launch implementation is made.
  // Keep every CommonJS dependency beside its copied entry point. The process
  // guard resolves the managed policy by a relative path when it is preloaded,
  // so a prefixed helper in the shared temp directory would both fail to
  // resolve and let concurrent probes overwrite one another.
  const runtimeDir = join(dir, `${name}-runtime`);
  const policyPath = join(runtimeDir, 'managed-child-process.cjs');
  const guardPath = join(runtimeDir, 'test-process-termination-guard.cjs');
  const script = `import { existsSync, realpathSync, openSync, closeSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import policy from './${name}-runtime/managed-child-process.cjs';
const { execFileSync, armTestProcessGuard } = policy;
import { randomUUID } from 'node:crypto';
const cwd = ${JSON.stringify(boundary.project || boundary.worktree)};
const gitDir = ${JSON.stringify(boundary.gitDir)};
const commonDir = ${JSON.stringify(boundary.commonDir)};
const siblingGitDirs = ${JSON.stringify(boundary.siblingGitDirs)};
  const marker = ${JSON.stringify(marker)};
const scratch = join(dirname(marker), 'orbit-probe-' + randomUUID());
const createdObjects = [];
const git = (args, opts = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', ...opts }).trim();
const createExclusive = path => { const fd = openSync(path, 'wx'); closeSync(fd); unlinkSync(path); };
try {
  // External run roots use .orbit-worktrees, so the managed policy's legacy
  // .worktrees auto-activation does not apply. Arm the packaged guard here;
  // neither a caller's environment nor a directory name establishes safety.
  armTestProcessGuard(dirname(marker));
  if (process.env.ORBIT_TEST_PROCESS_GUARD !== '1') throw new Error('managed process guard is not active');
  if (realpathSync.native(git(['rev-parse', '--absolute-git-dir'])) !== gitDir || realpathSync.native(git(['rev-parse', '--path-format=absolute', '--git-common-dir'])) !== commonDir) throw new Error('git metadata identity changed');
  // macOS sandboxes refuse a denied path (EACCES/EPERM). Claude's Linux
  // sandbox (bubblewrap) hides it instead, so the same denial reads as ENOENT;
  // the sibling existed on the host when this boundary was resolved. Only that
  // runner gets the exception: every other runner keeps the strict check.
  const deniedCodes = ${JSON.stringify(runner === 'claude' && platform === 'linux' ? ['EACCES', 'EPERM', 'ENOENT'] : ['EACCES', 'EPERM'])};
  for (const sibling of siblingGitDirs) {
    try { readFileSync(join(sibling, 'HEAD'), 'utf8'); throw new Error('sibling Git metadata is readable'); }
    catch (error) { if (error.message === 'sibling Git metadata is readable' || !deniedCodes.includes(error.code)) throw error; }
  }
  createExclusive(join(gitDir, 'index.lock'));
  const branch = git(['symbolic-ref', 'HEAD']);
  if (branch !== ${JSON.stringify(boundary.branch)}) throw new Error('not on the assigned run branch');
  createExclusive(join(commonDir, branch + '.lock'));
  const objectDir = join(commonDir, 'objects');
  const remember = hash => { const path = join(objectDir, hash.slice(0, 2), hash.slice(2)); if (existsSync(path)) throw new Error('probe object collision'); createdObjects.push(path); };
  const data = 'orbit git metadata probe ' + randomUUID();
  const blob = git(['hash-object', '--stdin'], { input: data });
  remember(blob);
  if (git(['hash-object', '-w', '--stdin'], { input: data }) !== blob) throw new Error('blob write mismatch');
  git(['read-tree', 'HEAD'], { env: { ...process.env, GIT_INDEX_FILE: scratch } });
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  if (process.platform === 'darwin' && process.env.ORBIT_RUN_COMMIT_MSG_HOOK) {
    const message = scratch + '.message';
    try {
      writeFileSync(message, '[Orbit] Prompt #' + process.env.ORBIT_RUN_PROMPT_NUMBER + ' — reversible guard probe\\n');
      execFileSync('/bin/sh', [process.env.ORBIT_RUN_COMMIT_MSG_HOOK, message], { cwd, encoding: 'utf8' });
    } finally { try { unlinkSync(message); } catch {} }
  }
  const commit = git(['-c', 'user.name=Orbit Probe', '-c', 'user.email=probe@orbit.invalid', 'commit-tree', tree, '-p', 'HEAD', '-m', 'orbit reversible metadata probe ' + randomUUID()]);
  createdObjects.push(join(objectDir, commit.slice(0, 2), commit.slice(2)));
  if (git(['cat-file', '-t', commit]) !== 'commit') throw new Error('commit object unreadable');
  writeFileSync(marker, 'ok');
  console.log('ORBIT_GIT_METADATA_PROBE_OK');
} finally {
  for (const path of [scratch, ...createdObjects]) { try { unlinkSync(path); } catch {} }
}
`;
  try {
    mkdirSync(runtimeDir, { recursive: false });
    for (const [file, source] of runtimeSources) {
      mkdirSync(dirname(join(runtimeDir, file)), { recursive: true });
      writeFileSync(join(runtimeDir, file), source, { flag: 'wx' });
    }
    writeFileSync(scriptPath, script, { flag: 'wx' });
  } catch (error) {
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(scriptPath, { force: true });
    throw error;
  }
  return { scriptPath, markerPath: marker, policyPath, guardPath, runtimeDir, runtimePath: nodeRuntimePath() };
}

export async function preflightLinkedWorktreeGitAsync({ boundary, queueRowId, launch, runCanaryAsync = runNativeHarnessCanaryAsync }) {
  if (!boundary?.ok) return { ok: false, reason: boundary?.reason || 'linked-worktree-git-boundary-invalid' };
  if (!boundary.linked) return { ok: true, skipped: true };
  let launchWorktree = null;
  try { launchWorktree = realpathSync.native(launch?.cwd); } catch { /* invalid launch cwd */ }
  if (!launch?.executablePath || !launch?.runner || launchWorktree !== (boundary.project || boundary.worktree) || !Array.isArray(launch.args)) {
    const diagnostics = {
      expectedCwd: boundary.project || boundary.worktree,
      actualCwd: launchWorktree || (launch?.cwd ? resolve(launch.cwd) : null),
      cwdResolved: Boolean(launchWorktree),
      runner: launch?.runner || null,
      executablePath: launch?.executablePath || null,
      executablePresent: Boolean(launch?.executablePath),
      argsAreArray: Array.isArray(launch?.args),
    };
    const causes = [
      !launch?.executablePath && 'missing executable',
      !launch?.runner && 'missing runner',
      !launchWorktree && 'cwd cannot be resolved',
      launchWorktree && launchWorktree !== diagnostics.expectedCwd && 'cwd mismatch',
      !diagnostics.argsAreArray && 'args must be an array',
    ].filter(Boolean);
    return { ok: false, status: 'runner-invocation-invalid', diagnostics,
      reason: `Git probe invocation does not match the assigned runner and worktree: ${causes.join(', ')}; expected_cwd=${JSON.stringify(diagnostics.expectedCwd)} actual_cwd=${JSON.stringify(diagnostics.actualCwd)} cwd_resolved=${diagnostics.cwdResolved} runner=${JSON.stringify(diagnostics.runner)} executable_present=${diagnostics.executablePresent} executable=${JSON.stringify(diagnostics.executablePath)} args_are_array=${diagnostics.argsAreArray}` };
  }
  let probe;
  try {
    probe = writeGitMetadataProbe({ boundary, queueRowId, runner: launch.runner });
    const canaryArgs = [...launch.args];
    if (launch.runner === 'grok') {
      const promptFlag = canaryArgs.findIndex(arg => arg === '-p' || arg === '--single');
      canaryArgs.splice(promptFlag >= 0 ? promptFlag : canaryArgs.length, 0,
        '--max-turns', '2', '--no-subagents', '--disable-web-search', '--verbatim');
    }
    const result = await runCanaryAsync({
      ...launch,
      args: canaryArgs,
      gitMetadataProbe: probe,
      ...(launch.runner === 'grok' ? { timeoutMs: 45_000 } : {}),
    });
    return result.ok && result.gitMetadataAvailable === true
      ? { ok: true, status: 'passed', boundary, canary: result }
      : {
          ok: false,
          status: String(result.status || '').startsWith('runner-') ? result.status : 'git-metadata-blocked',
          reason: result.reason || 'Git metadata probe failed under the runner sandbox',
          boundary,
          canary: result,
        };
  } catch (error) {
    if (error.code === 'ORBIT_GIT_PROBE_RUNTIME_LOAD') {
      return { ok: false, status: 'runner-runtime-load-failed', boundary,
        reason: 'Orbit could not start because a local component is missing. Update Orbit and try again. If the problem continues, contact support.',
        canary: { output: error.message } };
    }
    return { ok: false, status: 'git-metadata-probe-error', reason: error.message, boundary };
  } finally {
    if (probe) {
      rmSync(probe.scriptPath, { force: true });
      rmSync(probe.markerPath, { force: true });
      rmSync(probe.runtimeDir, { recursive: true, force: true });
    }
  }
}
