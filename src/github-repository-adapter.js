import {
  githubCreateRepo,
  githubCurrentUser,
  githubRepository,
  githubRepositoryById,
} from './github.js';
import { redactGitRemoteUrl } from './git-inspection.js';

const OPERATION_MARKER_PREFIX = 'Orbit private backup operation: ';

function operationDescription(operationId) {
  return `${OPERATION_MARKER_PREFIX}${operationId}`;
}

function normalizedIdentity(repository) {
  const id = repository?.id;
  const fullName = String(repository?.full_name || '').trim();
  if ((typeof id !== 'number' && typeof id !== 'string') || !fullName) {
    const error = new Error('GitHub did not return a durable repository identity.');
    error.code = 'PROVIDER_IDENTITY_MISSING';
    throw error;
  }
  if (repository.private !== true) {
    const error = new Error('Orbit only supports private GitHub backups.');
    error.code = 'PRIVATE_REPOSITORY_REQUIRED';
    throw error;
  }
  return {
    providerRepoId: String(id),
    providerFullName: fullName,
    sanitizedUrl: redactGitRemoteUrl(
      String(repository.clone_url || `https://github.com/${fullName}.git`),
    ),
    htmlUrl: String(repository.html_url || `https://github.com/${fullName}`),
    private: true,
    description: String(repository.description || ''),
  };
}

function isNotFound(error) {
  return error?.code === 'NOT_FOUND';
}

async function optionalRepository(read) {
  try {
    return await read();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Narrow adapter around the shipped create-repo service. The operation marker
 * lets a retry distinguish a repo created by this operation from an unrelated
 * same-name repository after a crash in the provider-create/config-save gap.
 */
export async function createPrivateGitHubRepository({
  operationId,
  requestedName,
}, {
  createRepository = githubCreateRepo,
} = {}) {
  const repository = await createRepository(
    requestedName,
    operationDescription(operationId),
    true,
  );
  return normalizedIdentity(repository);
}

/**
 * Reconcile by stored provider identity first, then by the authenticated
 * user's requested repo name plus Orbit's durable operation marker.
 */
export async function findGitHubBackupRepository({
  operationId,
  requestedName,
  providerRepoId = null,
  providerFullName = null,
}, {
  getCurrentUser = githubCurrentUser,
  getRepository = githubRepository,
  getRepositoryById = githubRepositoryById,
} = {}) {
  let repository = null;
  if (providerFullName) {
    repository = await optionalRepository(() => getRepository(providerFullName));
  }
  if (!repository && providerRepoId) {
    repository = await optionalRepository(() => getRepositoryById(providerRepoId));
  }
  if (!repository) {
    const user = await getCurrentUser();
    const login = String(user?.login || '').trim();
    if (!login) {
      const error = new Error('GitHub did not return the authenticated owner.');
      error.code = 'PROVIDER_IDENTITY_MISSING';
      throw error;
    }
    repository = await optionalRepository(() => getRepository(`${login}/${requestedName}`));
  }
  if (!repository) return null;

  const identity = normalizedIdentity(repository);
  if (providerRepoId && identity.providerRepoId !== String(providerRepoId)) {
    const error = new Error('The GitHub repository identity no longer matches this backup operation.');
    error.code = 'PROVIDER_IDENTITY_MISMATCH';
    throw error;
  }
  if (
    !providerRepoId
    && String(repository.description || '') !== operationDescription(operationId)
  ) {
    const error = new Error('A repository with this name already exists.');
    error.code = 'NAME_CONFLICT';
    throw error;
  }
  return identity;
}

export function githubBackupOperationDescription(operationId) {
  return operationDescription(operationId);
}
