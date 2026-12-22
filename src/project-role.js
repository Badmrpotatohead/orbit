export const PROJECT_ROLE_OWNED = 'owned';
export const PROJECT_ROLE_BUILD_ONLY = 'build-only';
export const PROJECT_ROLES = Object.freeze([
  PROJECT_ROLE_OWNED,
  PROJECT_ROLE_BUILD_ONLY,
]);

export function normalizeProjectRole(value) {
  if (value === PROJECT_ROLE_BUILD_ONLY || value === true) return PROJECT_ROLE_BUILD_ONLY;
  if (value === PROJECT_ROLE_OWNED || value === false || value == null || value === '') return PROJECT_ROLE_OWNED;
  return null;
}

export function projectRole(project) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) return PROJECT_ROLE_OWNED;
  if (project.role !== undefined) return normalizeProjectRole(project.role);
  return normalizeProjectRole(project.buildOnly);
}

export function isBuildOnlyProject(project) {
  return projectRole(project) === PROJECT_ROLE_BUILD_ONLY;
}

export function managedProjects(projects) {
  return Object.fromEntries(
    Object.entries(projects || {}).filter(([, project]) => !isBuildOnlyProject(project)),
  );
}

export function validateProjectRoles(config) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (!project || typeof project !== 'object' || Array.isArray(project)) continue;
    if (project.role === undefined) continue;
    if (!PROJECT_ROLES.includes(project.role)) {
      throw new Error(`Invalid project role for "${slug}": expected "owned" or "build-only".`);
    }
  }
  return true;
}
