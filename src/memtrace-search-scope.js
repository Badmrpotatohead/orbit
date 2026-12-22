import path from 'node:path';

const SEARCH_SCOPE_SOURCES = new Set([
  'explicit_repo_id',
  'explicit_file_path',
  'session_project',
  'workspace',
  'default_repo',
]);

export const REPO_SCOPE_UNRESOLVABLE_CODE = 'repo_scope_unresolvable';
export const REPO_SCOPE_UNRESOLVABLE_MESSAGE =
  'repo scope unresolvable — pass repo_id or project';

function summarizeRegisteredRepos(repos) {
  if (!Array.isArray(repos)) return [];
  return repos
    .filter((repo) => repo && typeof repo === 'object')
    .map((repo) => ({
      repo_id: repo.repo_id || repo.id || repo.name || null,
      name: repo.name || repo.displayName || repo.display_name || repo.slug || null,
      path: repo.path || repo.root || repo.root_path || repo.workspace || null,
    }));
}

export function buildRepoScopeUnresolvableError({ registeredRepos = [] } = {}) {
  return {
    error: REPO_SCOPE_UNRESOLVABLE_CODE,
    code: REPO_SCOPE_UNRESOLVABLE_CODE,
    message: REPO_SCOPE_UNRESOLVABLE_MESSAGE,
    isError: true,
    registeredRepos: summarizeRegisteredRepos(registeredRepos),
  };
}

function isAbsolutePath(value) {
  const text = String(value || '').trim();
  return !!text && (path.isAbsolute(text) || path.win32.isAbsolute(text));
}

export function normalizeCodeSearchScopeSource(value) {
  return SEARCH_SCOPE_SOURCES.has(value) ? value : 'default_repo';
}

export function buildCodeSearchScopeMetadata({
  searchedRepoId = null,
  searchedProjectSlug = null,
  searchedRepoName = null,
  scopeSource = 'default_repo',
} = {}) {
  const normalizedSource = normalizeCodeSearchScopeSource(scopeSource);
  const metadata = {
    searchedRepoId: searchedRepoId || null,
    scopeSource: normalizedSource,
  };
  if (searchedProjectSlug) metadata.searchedProjectSlug = searchedProjectSlug;
  if (searchedRepoName) metadata.searchedRepoName = searchedRepoName;
  return metadata;
}

export async function resolveCodeSearchScope({
  args = {},
  sessionProjectSlug = null,
  projects = {},
  memtraceProxy = null,
  restrictToSessionProject = false,
} = {}) {
  if (restrictToSessionProject) {
    // Resolve the authenticated project first; explicit caller arguments cannot
    // widen a project client into the owner's multi-repository workspace.
    const scoped = await resolveCodeSearchScope({ args: { scope: 'project' },
      sessionProjectSlug, projects, memtraceProxy });
    const refused = () => ({ scopeError: { error: 'project_scope_unavailable',
      message: 'Shared canonical index unavailable for this project; use local files.', isError: true } });
    if (!scoped.repoIdForSearch) return refused();
    if (args.scope === 'workspace' || args.allow_default_repo === true || args.allowDefaultRepo === true) return refused();
    if (args.repo_id && args.repo_id !== scoped.repoIdForSearch) return refused();
    if (args.file_path) {
      if (!isAbsolutePath(args.file_path)) return refused();
      const fileRepo = await memtraceProxy?.resolveRepoIdForFilePath?.(args.file_path);
      if (fileRepo !== scoped.repoIdForSearch) return refused();
    }
    return scoped;
  }
  const allowDefaultRepo = args?.allowDefaultRepo === true || args?.allow_default_repo === true;
  const requestedScope = typeof args?.scope === 'string' ? args.scope.trim().toLowerCase() : null;

  // 1. An explicit repo_id always wins — narrow to exactly that repo.
  const repoId = typeof args?.repo_id === 'string' && args.repo_id.trim()
    ? args.repo_id.trim()
    : null;
  if (repoId) {
    return {
      repoIdForSearch: repoId,
      scopeSource: 'explicit_repo_id',
      searchedProjectSlug: null,
      searchedRepoName: null,
    };
  }

  // 2. An absolute file_path pins the repo that contains it.
  const filePath = typeof args?.file_path === 'string' && args.file_path.trim()
    ? args.file_path.trim()
    : null;
  if (filePath && isAbsolutePath(filePath)) {
    const resolver = typeof memtraceProxy?.resolveRepoIdForFilePath === 'function'
      ? memtraceProxy.resolveRepoIdForFilePath.bind(memtraceProxy)
      : (typeof memtraceProxy?.resolveRepoIdForProjectPath === 'function'
          ? memtraceProxy.resolveRepoIdForProjectPath.bind(memtraceProxy)
          : null);
    const fileRepoId = resolver ? await resolver(filePath) : null;
    if (fileRepoId) {
      return {
        repoIdForSearch: fileRepoId,
        scopeSource: 'explicit_file_path',
        searchedProjectSlug: null,
        searchedRepoName: null,
      };
    }
  }

  // 3. Explicit project scope — narrow to the caller's session project when asked.
  //    If the project can't be resolved to a repo, fall through to workspace-wide
  //    rather than erroring or silently pinning the wrong single repo (the old
  //    "only ever searches BLC" bug). See context/design-memtrace-first-tier.md.
  if (requestedScope === 'project') {
    const slug = typeof sessionProjectSlug === 'string' && sessionProjectSlug.trim()
      ? sessionProjectSlug.trim()
      : null;
    if (slug) {
      const project = projects?.[slug] || null;
      if (project?.path && typeof memtraceProxy?.resolveRepoIdForProjectPath === 'function') {
        const sessionRepoId = await memtraceProxy.resolveRepoIdForProjectPath(project.path);
        if (sessionRepoId) {
          return {
            repoIdForSearch: sessionRepoId,
            scopeSource: 'session_project',
            searchedProjectSlug: slug,
            searchedRepoName: project.name || project.displayName || project.display_name || slug,
          };
        }
      }
      if (typeof memtraceProxy?.resolveRepoIdForProjectSlug === 'function') {
        const sessionRepoId = memtraceProxy.resolveRepoIdForProjectSlug(slug);
        if (sessionRepoId) {
          return {
            repoIdForSearch: sessionRepoId,
            scopeSource: 'session_project',
            searchedProjectSlug: slug,
            searchedRepoName: project?.name || project?.displayName || project?.display_name || slug,
          };
        }
      }
    }
    // project scope requested but unresolvable → fall through to workspace-wide.
  }

  // 4. Orbit-internal default-repo opt-in (used by the index-evidence probe, never
  //    by agents). Preserves the legacy single-default-repo behavior for that path.
  if (allowDefaultRepo) {
    return {
      repoIdForSearch: null,
      scopeSource: 'default_repo',
      searchedProjectSlug: null,
      searchedRepoName: null,
      allowDefaultRepo: true,
    };
  }

  // 5. Default for agents: search the ENTIRE workspace (all indexed repos). Omit
  //    repo_id so Memtrace searches every project — matches the documented default
  //    and is what "first-tier" cross-project search should do.
  return {
    repoIdForSearch: null,
    scopeSource: 'workspace',
    searchedProjectSlug: null,
    searchedRepoName: null,
    workspaceWide: true,
  };
}
