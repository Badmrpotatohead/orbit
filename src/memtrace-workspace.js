import path from 'node:path';

const REPO_PATH_FIELDS = [
  'path',
  'repo_path',
  'repoPath',
  'workspace_path',
  'workspacePath',
  'project_path',
  'projectPath',
  'root_path',
  'rootPath',
  'absolute_path',
  'absolutePath',
  'directory',
  'dir',
  'location',
];

export function memtraceRepoId(repo) {
  if (!repo || typeof repo !== 'object') return typeof repo === 'string' ? repo : null;
  return repo.repo_id || repo.repoId || repo.id || repo.uuid || repo.slug || repo.name || null;
}

export function memtraceRepoPathCandidates(repo) {
  if (!repo || typeof repo !== 'object') return [];
  return REPO_PATH_FIELDS
    .map((field) => repo[field])
    .filter((value) => typeof value === 'string' && value.trim());
}

function _looksWindowsPath(value) {
  return /^[a-zA-Z]:[\\/]/.test(String(value || '')) || /^\\\\/.test(String(value || ''));
}

export function normalizeMemtracePath(value, {
  basePath = process.cwd(),
  platform = process.platform,
  resolvePath = true,
} = {}) {
  const raw = String(value || '').trim().replace(/^\\\\\?\\/, '');
  if (!raw) return '';

  const useWin = platform === 'win32' || _looksWindowsPath(raw) || _looksWindowsPath(basePath);
  const pathMod = useWin ? path.win32 : path;
  let normalized = raw;
  if (resolvePath) {
    normalized = pathMod.isAbsolute(raw) ? pathMod.normalize(raw) : pathMod.resolve(basePath || process.cwd(), raw);
  } else {
    normalized = pathMod.normalize(raw);
  }
  normalized = normalized.replace(/\\/g, '/');
  while (normalized.length > 1 && /\/$/.test(normalized) && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return useWin ? normalized.toLowerCase() : normalized;
}

export function findMemtraceRepoByProjectPath(repos, projectPath, options = {}) {
  const projectNorm = normalizeMemtracePath(projectPath, options);
  if (!projectNorm) return null;

  for (const repo of Array.isArray(repos) ? repos : []) {
    const repoId = memtraceRepoId(repo);
    if (!repoId) continue;
    for (const repoPath of memtraceRepoPathCandidates(repo)) {
      const repoNorm = normalizeMemtracePath(repoPath, options);
      if (repoNorm && repoNorm === projectNorm) {
        return { repo, repoId, matchedPath: repoPath, normalizedPath: repoNorm };
      }
    }
  }
  return null;
}

export function resolveMemtraceRepoIdFromRepos(repos, { projectPath, cachedRepoId = null, basePath = process.cwd() } = {}) {
  const match = findMemtraceRepoByProjectPath(repos, projectPath, { basePath });
  if (!match) return null;
  const repoId = String(match.repoId || '').trim();
  if (!repoId) return null;

  const cached = typeof cachedRepoId === 'string' && cachedRepoId.trim() ? cachedRepoId.trim() : null;
  if (!cached) return repoId;

  const cachedMatchesPath = String(repoId).toLowerCase() === cached.toLowerCase();
  return cachedMatchesPath ? cached : repoId;
}

export function buildMemtraceWorkspaceLaunchConfig({
  workspaceMode = 'parent',
  workspacePath = null,
  workspaceName = null,
  requiredRepoPaths = [],
  projectRoot,
  defaultParentWorkspace = null,
} = {}) {
  const orbitRoot = path.resolve(projectRoot || process.cwd());
  const parentDefault = defaultParentWorkspace ? path.resolve(defaultParentWorkspace) : path.dirname(orbitRoot);

  // Named Workspace: `memtrace start --workspace <NAME>` boots a registry-backed
  // group of explicitly-chosen repos with its OWN data dir, instead of indexing
  // every git repo under a parent path. This is the scoped-index escape hatch —
  // point Orbit at e.g. "core" (Orbit + Image Studio + BLC) and the daemon only
  // carries those, so its footprint scales to what's actually being worked on,
  // not the whole 25-repo workspace. The name is passed through verbatim: it must
  // NOT be path.resolve()d or it becomes a bogus absolute path.
  const trimmedName = typeof workspaceName === 'string' ? workspaceName.trim() : '';
  if (workspaceMode === 'named' && trimmedName) {
    const required = (Array.isArray(requiredRepoPaths) ? requiredRepoPaths : [])
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.trim());
    return {
      args: ['start', '--workspace', trimmedName, '--no-browser', '--bless-workspace'],
      workspaceMode: 'named',
      workspaceName: trimmedName,
      workspacePath: null,
      requiredRepoPaths: required,
      // No parent dir to cd into; run from Orbit's root. The daemon resolves the
      // named workspace's data dir from its own registry, independent of cwd.
      cwd: orbitRoot,
    };
  }

  const mode = workspaceMode === 'single' ? 'single' : 'parent';
  const requestedWorkspace = typeof workspacePath === 'string' && workspacePath.trim()
    ? path.resolve(workspacePath.trim())
    : (mode === 'parent' ? parentDefault : orbitRoot);
  const cwd = mode === 'parent' ? requestedWorkspace : orbitRoot;
  return {
    args: ['start', '--workspace', requestedWorkspace, '--no-browser'],
    workspaceMode: mode,
    workspacePath: requestedWorkspace,
    cwd,
  };
}

export function resolveMemtraceWorkspaceSettings({
  sourceConfig = {},
  projectRoot = process.cwd(),
  defaultWorkspacePath = path.dirname(path.resolve(projectRoot)),
} = {}) {
  const memtrace = sourceConfig?.memtrace && typeof sourceConfig.memtrace === 'object'
    ? sourceConfig.memtrace
    : {};
  const requestedMode = String(memtrace.workspaceMode || '').trim().toLowerCase();
  const workspaceName = typeof memtrace.workspaceName === 'string' ? memtrace.workspaceName.trim() : '';
  const workspaceMode = requestedMode === 'named' && workspaceName
    ? 'named'
    : (requestedMode === 'single' ? 'single' : 'parent');
  const workspacePath = workspaceMode === 'named'
    ? null
    : (workspaceMode === 'parent'
        ? path.resolve(defaultWorkspacePath)
        : (typeof memtrace.workspacePath === 'string' && memtrace.workspacePath.trim()
            ? path.resolve(memtrace.workspacePath.trim())
            : path.resolve(projectRoot)));
  return {
    workspaceMode,
    workspaceName: workspaceMode === 'named' ? workspaceName : null,
    workspacePath,
    defaultWorkspacePath: path.resolve(defaultWorkspacePath),
  };
}

function _expectedMemdbPath(workspacePath) {
  return path.join(path.resolve(workspacePath), '.memdb');
}

function _extractActualDataDir(...sources) {
  const fields = [
    'data_dir',
    'dataDir',
    'memdb_path',
    'memdbPath',
    'database_path',
    'databasePath',
    'db_path',
    'dbPath',
    'storage_path',
    'storagePath',
  ];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const field of fields) {
      const value = source[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function _extractWorkspaceName(...sources) {
  const fields = ['workspace_name', 'workspaceName', 'workspace', 'workspace_id', 'workspaceId'];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const field of fields) {
      const value = source[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function _repoPaths(repos) {
  return (Array.isArray(repos) ? repos : []).flatMap((repo) => memtraceRepoPathCandidates(repo));
}

/**
 * Validate that a responsive Memtrace daemon owns the configured workspace.
 *
 * Shared state is deliberately not accepted as evidence here: it can describe
 * the previous daemon after port 3030 has been claimed by another process. The
 * caller must provide observations made from the live owner (/api/health,
 * /api/repos, and process inspection) in one pass.
 */
export function validateMemtraceWorkspaceIdentity({
  workspaceMode = 'parent',
  workspacePath = null,
  workspaceName = null,
  projectRoot = null,
  repos = [],
  health = null,
  processInfo = null,
  requiredRepoPaths = null,
  responsive = true,
} = {}) {
  if (!responsive) return { state: 'unavailable', failedPrecondition: 'probe', message: 'Memtrace is temporarily unavailable.' };

  const actualDataDir = _extractActualDataDir(health, processInfo);
  const actualWorkspaceName = _extractWorkspaceName(health, processInfo);
  const expectedName = typeof workspaceName === 'string' ? workspaceName.trim() : '';
  const repoPaths = _repoPaths(repos);
  const orbitPresent = !!(projectRoot && findMemtraceRepoByProjectPath(repos, projectRoot, { basePath: projectRoot }));
  const orbitOnly = orbitPresent && (Array.isArray(repos) && repos.length === 1);
  const required = (Array.isArray(requiredRepoPaths) ? requiredRepoPaths : [])
    .filter((value) => typeof value === 'string' && value.trim());
  const missingRequired = required.filter((expectedPath) => !repoPaths.some((actualPath) => (
    normalizeMemtracePath(actualPath, { basePath: projectRoot || process.cwd() })
      === normalizeMemtracePath(expectedPath, { basePath: projectRoot || process.cwd() })
  )));

  if (workspaceMode === 'named' && expectedName) {
    if (actualWorkspaceName && actualWorkspaceName.toLowerCase() !== expectedName.toLowerCase()) {
      return {
        state: 'wrong', kind: 'workspace-mismatch', exact: true,
        failedPrecondition: 'workspaceName',
        expectedWorkspaceName: expectedName, actualWorkspaceName, actualDataDir,
        message: `Orbit expects named workspace ${expectedName}, but the running daemon owns ${actualWorkspaceName}.`,
      };
    }
    // Panel selections may contain one repo, exclude Orbit, or be empty. An
    // explicit roster and matching live name establish those scoped owners.
    if (Array.isArray(requiredRepoPaths) && missingRequired.length === 0
      && (actualWorkspaceName || (required.length > 0 && Array.isArray(repos) && repos.length === required.length))) {
      return {
        state: 'correct', expectedWorkspaceName: expectedName,
        actualWorkspaceName: actualWorkspaceName || null, actualDataDir, repos,
        identityEvidence: { reposResult: Array.isArray(repos), orbitPresent, actualDataDir: !!actualDataDir },
      };
    }
    // A single Orbit repo is positive evidence of the standalone store, even
    // when a daemon does not expose its data directory or workspace name.
    if (orbitOnly || missingRequired.length) {
      return {
        state: 'wrong', kind: 'workspace-mismatch', exact: false,
        failedPrecondition: orbitOnly ? 'orbitPresent' : 'requiredRepoPaths',
        expectedWorkspaceName: expectedName,
        actualWorkspaceName: actualWorkspaceName || null,
        actualDataDir,
        missingRequiredRepoPaths: missingRequired,
        message: orbitOnly
          ? `Orbit expects named workspace ${expectedName}, but the running daemon exposes only the Orbit repository.`
          : `Orbit expects named workspace ${expectedName}, but the running daemon is missing configured workspace repositories.`,
      };
    }
    // Live repository evidence including Orbit and every configured member is
    // sufficient even when this Memtrace version exposes no workspace label.
    // Any observed name still had to pass the exact-match guard above.
    if (orbitPresent && missingRequired.length === 0) {
      return {
        state: 'correct', expectedWorkspaceName: expectedName,
        actualWorkspaceName: actualWorkspaceName || null, actualDataDir, repos,
        identityEvidence: { reposResult: Array.isArray(repos), orbitPresent, actualDataDir: !!actualDataDir },
      };
    }
    return {
      state: 'inconclusive', kind: 'workspace-identity-unavailable',
      failedPrecondition: Array.isArray(repos) ? 'orbitPresent' : 'reposResult',
      expectedWorkspaceName: expectedName, actualWorkspaceName, actualDataDir,
      message: `Memtrace responded, but Orbit could not confirm that it owns named workspace ${expectedName}.`,
    };
  }

  if (workspaceMode === 'parent' && workspacePath && projectRoot) {
    const mismatch = detectMemtraceWorkspaceMismatch({
      workspaceMode, workspacePath, projectRoot, repos, health, processInfo,
    });
    if (mismatch) return { state: 'wrong', failedPrecondition: 'actualDataDir', ...mismatch, actualDataDir };
    if (actualDataDir || orbitPresent) {
      return {
        state: 'correct', actualDataDir, repos,
        identityEvidence: { reposResult: Array.isArray(repos), orbitPresent, actualDataDir: !!actualDataDir },
      };
    }
    return {
      state: 'inconclusive', kind: 'workspace-identity-unavailable',
      failedPrecondition: Array.isArray(repos) ? 'orbitPresent' : 'reposResult',
      message: 'Memtrace responded, but its parent workspace could not be confirmed.',
    };
  }

  // A single-repo workspace can only be confirmed from the live repo roster.
  if (workspaceMode === 'single' && projectRoot) {
    if (orbitPresent) return { state: 'correct', actualDataDir, repos, identityEvidence: { reposResult: Array.isArray(repos), orbitPresent, actualDataDir: !!actualDataDir } };
    return { state: 'inconclusive', kind: 'workspace-identity-unavailable', failedPrecondition: Array.isArray(repos) ? 'orbitPresent' : 'reposResult', message: 'Memtrace responded, but its single-repository workspace could not be confirmed.' };
  }
  return { state: 'inconclusive', kind: 'workspace-identity-unavailable', failedPrecondition: 'workspaceConfiguration', message: 'Memtrace workspace configuration is incomplete.' };
}

export function detectMemtraceWorkspaceMismatch({
  workspaceMode = 'parent',
  workspacePath,
  workspaceName = null,
  projectRoot,
  daemonCwd = null,
  repos = [],
  health = null,
  state = null,
  processInfo = null,
} = {}) {
  if (workspaceMode === 'named' && typeof workspaceName === 'string' && workspaceName.trim()) {
    const identity = validateMemtraceWorkspaceIdentity({
      workspaceMode, workspaceName, projectRoot, repos, health, processInfo,
    });
    return identity.state === 'wrong' ? identity : null;
  }
  if (workspaceMode !== 'parent' || !workspacePath || !projectRoot) return null;
  const expected = _expectedMemdbPath(workspacePath);
  const orbitMemdb = _expectedMemdbPath(projectRoot);
  const actual = _extractActualDataDir(health, state, processInfo);
  const expectedNorm = normalizeMemtracePath(expected);
  const orbitNorm = normalizeMemtracePath(orbitMemdb);

  if (actual) {
    const actualNorm = normalizeMemtracePath(actual);
    if (actualNorm && actualNorm !== expectedNorm) {
      return {
        kind: 'workspace-mismatch',
        exact: true,
        expectedMemdbPath: expected,
        actualMemdbPath: actual,
        message: `Expected ${expected}, but Memtrace appears to be using ${actual}.`,
      };
    }
    return null;
  }

  const daemonCwdNorm = normalizeMemtracePath(daemonCwd || '');
  const projectRootNorm = normalizeMemtracePath(projectRoot);
  const repoMatchesOrbitOnly = Array.isArray(repos) && repos.length === 1
    && !!findMemtraceRepoByProjectPath(repos, projectRoot, { basePath: projectRoot });
  if ((daemonCwdNorm && daemonCwdNorm === projectRootNorm) || repoMatchesOrbitOnly) {
    return {
      kind: 'suspected-workspace-mismatch',
      exact: false,
      expectedMemdbPath: expected,
      suspectedMemdbPath: orbitMemdb,
      message: `Expected ${expected}, but Memtrace appears to be using the Orbit repo workspace.`,
    };
  }

  if (orbitNorm === expectedNorm) return null;
  return null;
}
