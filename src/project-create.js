// The one project-creation path (#8483).
//
// `orbit_create_project` (src/mcp-server.js) and the brainstorm commit
// (src/brainstorm-commit.js) both call createOrbitProject. Neither carries its
// own copy of these steps: createRegisteredProject, the project's Orbit MCP
// access, the live config entry and the memtrace auto-register.
//
// The runtime pieces with side effects outside the project (agent MCP config
// files, the memtrace daemon) are loaded on first use so a test can import this
// module, and a caller can pass its own, without starting them.
import { join, resolve } from 'node:path';
import { createRegisteredProject } from './project-scaffold.js';
import { loadConfig, resolveCanonicalProjectsRoot } from './config.js';
import { log as defaultLog } from './logger.js';

/** Where a new project goes when no folder is given: <projects root>/<slug>. */
export function defaultProjectFolder(config, slug) {
  return join(resolveCanonicalProjectsRoot(config), slug);
}

async function defaultEnsureMcpAccess(slug) {
  const { ensureProjectOrbitMcpAccess } = await import('./orbit-session-bootstrap-runtime.js');
  return ensureProjectOrbitMcpAccess(slug);
}

async function defaultRegisterMemtrace(projects, options) {
  const { ensureAllProjectsRegistered } = await import('./memtrace-proxy.js');
  return ensureAllProjectsRegistered(projects, options);
}

/**
 * Create and register a project. `config` is the caller's live config object;
 * the new entry is added to `config.projects`. Throws the registration error
 * unchanged; on failure an entry this call added to `config.projects` is removed.
 */
export async function createOrbitProject({
  slug,
  name,
  projectPath = null,
  config,
  watchMemtraceProject = null,
  ensureMcpAccess = defaultEnsureMcpAccess,
  registerMemtrace = defaultRegisterMemtrace,
  loadDiskConfig = loadConfig,
  createProject = createRegisteredProject,
  log = defaultLog,
}) {
  if (!config || typeof config !== 'object') throw new TypeError('createOrbitProject: config is required');
  if (!config.projects || typeof config.projects !== 'object') config.projects = {};
  const folder = projectPath ? resolve(projectPath) : defaultProjectFolder(config, slug);
  const hadEntry = Object.hasOwn(config.projects, slug);
  try {
    const result = await createProject({
      slug,
      name,
      projectPath: folder,
      existingProjects: config.projects,
      watchMemtraceProject,
    });
    await ensureMcpAccess(slug);
    config.projects[slug] = result.project;
    const diskConfig = loadDiskConfig();
    void Promise.resolve()
      .then(() => registerMemtrace({ [slug]: result.project }, {
        log,
        workspacePath: resolveCanonicalProjectsRoot(diskConfig),
        resourcePolicyEnabled: diskConfig.settings?.memtraceCpuGovernorEnabled !== false,
      }))
      .catch((err) => log(`[memtrace] auto-register after create_project failed: ${err?.message || err}`));
    return { ...result, slug, name, path: result.project.path };
  } catch (err) {
    if (!hadEntry) delete config.projects[slug];
    throw err;
  }
}
