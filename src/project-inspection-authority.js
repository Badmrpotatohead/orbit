import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { getSivantsNodeId } from './multi-node.js';

export const PROJECT_INSPECTION_SKIP_NOT_GIT = 'not-git-repository';

const normalizeNodeId = value => String(value || '').trim().toLowerCase();

function isExistingDirectory(projectPath) {
  try {
    return Boolean(projectPath) && existsSync(projectPath) && statSync(projectPath).isDirectory();
  } catch {
    return false;
  }
}

function isGitRepository(projectPath) {
  try {
    return Boolean(projectPath) && existsSync(join(projectPath, '.git'));
  } catch {
    return false;
  }
}

/**
 * Path-dependent inspection is local-authority work. The lease is authoritative
 * when present; pre-lease registrations retain their explicit authority/source
 * binding. Registrations without a usable identity are inspected fail-closed.
 */
export function projectInspectionAuthority(project, { nodeId = getSivantsNodeId() } = {}) {
  const localNodeId = normalizeNodeId(nodeId);
  const lease = project?.authority?.projectLease;
  const leaseHolderNodeId = normalizeNodeId(lease?.holderNodeId);
  const authorityNodeId = normalizeNodeId(project?.authority?.authorityNodeId);
  const sourceNodeId = normalizeNodeId(project?.sourceNodeId);
  const holderNodeId = leaseHolderNodeId || authorityNodeId || sourceNodeId;
  const ownershipSource = leaseHolderNodeId
    ? 'project-authority-lease'
    : (authorityNodeId ? 'project-authority-record' : (sourceNodeId ? 'source-node-id' : null));
  if (!holderNodeId || !localNodeId || holderNodeId === localNodeId) {
    return {
      owned: true,
      localNodeId: localNodeId || null,
      holderNodeId: holderNodeId || null,
      ownershipSource,
      reason: holderNodeId ? 'project-authority-held-locally' : 'no-explicit-project-authority',
    };
  }
  return {
    owned: false,
    localNodeId,
    holderNodeId,
    ownershipSource,
    leaseId: lease?.leaseId || null,
    leaseState: lease?.state || null,
    reason: 'project-authority-held-by-another-node',
  };
}

export function partitionProjectsForInspection(projects = {}, options = {}) {
  const ownedProjects = {};
  const skippedProjects = [];
  for (const [project, registration] of Object.entries(projects || {})) {
    const authority = projectInspectionAuthority(registration, options);
    if (!authority.owned) {
      skippedProjects.push({ project, ...authority });
      continue;
    }
    // An existing non-Git directory is ineligible for salvage/remote Git
    // inspection. Missing or unreadable paths stay eligible so the caller can
    // report an unexpected inspection failure instead of a silent skip.
    if (isExistingDirectory(registration?.path) && !isGitRepository(registration.path)) {
      skippedProjects.push({
        project,
        owned: true,
        localNodeId: authority.localNodeId,
        holderNodeId: authority.holderNodeId,
        ownershipSource: authority.ownershipSource,
        reason: PROJECT_INSPECTION_SKIP_NOT_GIT,
      });
      continue;
    }
    ownedProjects[project] = registration;
  }
  return { ownedProjects, skippedProjects };
}

export function inspectNeedsYouProjectSalvageRefs(projects = {}, {
  nodeId,
  inspectProject,
} = {}) {
  if (typeof inspectProject !== 'function') throw new Error('inspectProject is required');
  const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
  const salvageRefsByProject = {};
  const inspectionErrors = [];
  for (const [project, registration] of Object.entries(ownedProjects)) {
    if (!registration?.path) continue;
    try {
      salvageRefsByProject[project] = inspectProject(project, registration) || [];
    } catch (error) {
      inspectionErrors.push({ project, error: error?.message || String(error) });
    }
  }
  return { ownedProjects, skippedProjects, salvageRefsByProject, inspectionErrors };
}
