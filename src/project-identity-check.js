// The slug and display-name rules every project registration checks (#8483:
// moved here from src/project-scaffold.js so the brainstorm draft can check a
// proposed identity at save time without loading the scaffolder).
export function assertSafeProjectIdentity(slug, projectName) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug)) {
    throw new Error('Project slug must be lowercase alphanumeric with optional internal hyphens.');
  }
  if (typeof projectName !== 'string' || !projectName.trim()) {
    throw new Error('Project name is required.');
  }
  if (/[\\/:*?"<>|\0]/.test(projectName) || projectName.includes('..')) {
    throw new Error('Project name cannot contain path separators, traversal, or reserved filename characters.');
  }
}
