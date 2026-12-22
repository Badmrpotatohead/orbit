import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const APOLLO_CONTEXT_ALLOW_LIST = [
  { name: 'orbit-apollo-reference', projects: ['*'], label: 'Apollo Reference' },
  { name: 'imagestudio-apollo-reference', projects: ['imagestudio'], label: 'Image Studio Reference' },
  { name: '{slug}-reference', projects: ['*'], label: 'Project Reference' },
];

export function apolloContextEntryAppliesToProject(entry, slug) {
  const projects = Array.isArray(entry?.projects) ? entry.projects : [];
  return projects.includes('*') || projects.includes(slug);
}

export function apolloBuildContextCacheKey(slug, filesToLoad) {
  const projectKey = slug || '__global';
  const fileKey = filesToLoad
    .map(file => `${file.key}:${file.path}`)
    .sort()
    .join('|');
  return `${projectKey}:${fileKey}`;
}

function firstExistingCoreContextFile(coreContextDir, filenames) {
  if (!coreContextDir) return null;
  for (const filename of filenames) {
    const filePath = join(coreContextDir, filename);
    if (existsSync(filePath)) return filePath;
  }
  return null;
}

export function resolveApolloContextEntry(entry, slug, options = {}) {
  if (!apolloContextEntryAppliesToProject(entry, slug)) return null;

  const {
    coreContextDir,
    imageStudio,
    projects = {},
    projectRoot,
    imageStudioFallbackPath,
  } = options;

  const coreFile = firstExistingCoreContextFile(coreContextDir, [
    `${entry.name}.md`,
    entry.name === 'orbit-apollo-reference' ? 'orbit-reference.md' : null,
    entry.name === 'imagestudio-apollo-reference' ? 'imagestudio-apollo-reference.md' : null,
    entry.name === 'imagestudio-apollo-reference' ? 'apollo-is-integration.md' : null,
  ].filter(Boolean));

  if (coreFile) {
    return { path: coreFile, label: entry.label, key: entry.name };
  }

  if (entry.name === 'orbit-apollo-reference') {
    if (!projectRoot) return null;
    return { path: join(projectRoot, 'context', 'orbit-reference.md'), label: entry.label, key: entry.name };
  }
  if (entry.name === 'imagestudio-apollo-reference') {
    const configuredPath = projects?.imagestudio?.path || projects?.['image-studio']?.path || imageStudio?.path;
    const imageStudioPath = configuredPath || imageStudioFallbackPath;
    if (!imageStudioPath) return null;
    return { path: join(imageStudioPath, 'context', 'imagestudio-reference.md'), label: entry.label, key: entry.name };
  }
  if (entry.name === '{slug}-reference') {
    if (!slug || !projects[slug]) return null;
    return { path: join(projects[slug].path, 'context', `${slug}-reference.md`), label: `Project Reference: ${slug}`, key: `${slug}-reference` };
  }

  return null;
}
