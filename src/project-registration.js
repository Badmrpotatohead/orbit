import { randomUUID } from 'node:crypto';
import { getGitCapability, sanitizeGitFailure } from './git-capability.js';
import { normalize, resolve, sep } from 'node:path';

import { getProject, mutateConfig, patchProject } from './config.js';
import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { discoverProjectGit, readProjectGitAdoption, resolveProjectGitPublishMetadata } from './git-inspection.js';
import {
  createOrbitGitAttempt,
  gitCommitExists,
  initializeProjectGit,
  orbitHeadMatchesAttempt,
  readOrbitHeadProof,
} from './project-git-initializer.js';
import { log } from './logger.js';
import { normalizeProjectRole } from './project-role.js';
import { GIT_PUBLISH_MODES } from './git-publish-state.js';
import {
  currentProjectAuthorityContext,
  ensureProjectAuthorityRecord,
} from './project-authority.js';
import { reconcileProjectWorktreeScaffold } from './project-worktree-scaffolding.js';
import { refreshPublicationWriterLaneForConfiguredProject, seedPublicationWriterLaneForConfiguredProject } from './publication-writer-gate.js';
import { assertCanonicalRootLinksSafe } from './canonical-root-link-guard.js';
import { freshProjectId, isStableProjectId } from './project-identity.js';

export const PROJECT_REGISTRATION_SOURCES = Object.freeze({
  NEW_LOCAL_IMPORT: 'new-local-import',
  QUBIC_ONBOARDING: 'qubic-onboarding',
  GUIDED_QUBIC: 'guided-qubic',
  MCP_CREATE_PROJECT: 'mcp-create-project',
  CROSS_NODE_IMPORT: 'cross-node-import',
  CLI: 'cli',
});

const REGISTRATION_SOURCE_SET = new Set(Object.values(PROJECT_REGISTRATION_SOURCES));
const FRESH_SCAFFOLD_SOURCES = new Set([
  PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING,
  PROJECT_REGISTRATION_SOURCES.GUIDED_QUBIC,
  PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
]);
const GIT_REGISTRATION_MESSAGES = Object.freeze({
  adopted: "Project imported — Orbit found and kept the project's existing Git history.",
  initialized_committed: 'Project created — Orbit also started local version history.',
  nested_parent_repo: "Project ready — Orbit uses the parent repository's existing Git history for this project.",
  unavailable: "Project created — local version history couldn't be started because Git was unavailable. Ready to use; retry later.",
  malformed: "Project created — Orbit couldn't read this folder's Git state, so it left it alone. The project is ready; retry later.",
  failed: "Project created — Orbit couldn't read this folder's Git state, so it left it alone. The project is ready; retry later.",
});
const PROJECT_COLORS = Object.freeze([
  '#00897B', '#F59E0B', '#6366F1', '#F43F5E',
  '#10B981', '#F97316', '#8B5CF6', '#0EA5E9',
]);
const INPUT_FIELDS = new Set([
  'slug', 'path', 'displayName', 'contextDir', 'completionLog', 'status',
  'progress', 'handoffDefaultMode', 'type', 'stack', 'role', 'icon', 'tags',
  'hiddenUntilBuilt', 'color', 'colorIndex', 'memtraceRepoId', 'sourceNode',
  'sourceNodeId', 'source', 'gitPublish', 'projectId',
  'workspaceBranch',
]);

const pendingSettlements = new Map();

function normalizeSlug(value) {
  const slug = String(value || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug)) {
    throw new Error('Project slug must be lowercase alphanumeric with optional internal hyphens.');
  }
  return slug;
}

function comparablePath(value) {
  const normalized = normalize(resolve(value));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('registerProject requires an input object');
  }
  const unknown = Object.keys(input).filter((key) => !INPUT_FIELDS.has(key));
  if (unknown.length) throw new Error(`Unknown project registration field(s): ${unknown.join(', ')}`);
  const slug = normalizeSlug(input.slug);
  if (typeof input.path !== 'string' || !input.path.trim()) {
    throw new Error('Project path must be a non-empty string.');
  }
  if (!REGISTRATION_SOURCE_SET.has(input.source)) {
    throw new Error(`Project registration source must be one of: ${[...REGISTRATION_SOURCE_SET].join(', ')}`);
  }
  if (input.handoffDefaultMode !== undefined && !['inherit', 'override'].includes(input.handoffDefaultMode)) {
    throw new Error('handoffDefaultMode must be "inherit" or "override".');
  }
  if (input.tags !== undefined && !Array.isArray(input.tags)) {
    throw new Error('Project registration tags must be an array.');
  }
  const role = normalizeProjectRole(input.role);
  if (!role) throw new Error('Project role must be "owned" or "build-only".');
  if (input.projectId !== undefined && !isStableProjectId(input.projectId)) {
    throw new Error('Project registration projectId must be a stable project ID.');
  }
  const projectPath = resolve(input.path);
  assertCanonicalRootLinksSafe(projectPath);
  return { slug, path: projectPath, role };
}

function nextColor(projects, preferredColor, preferredIndex) {
  const used = new Set(Object.values(projects).map((project) => project?.colorIndex).filter(Number.isInteger));
  if (Number.isInteger(preferredIndex) && preferredIndex >= 0 && !used.has(preferredIndex)) {
    return {
      color: preferredColor || PROJECT_COLORS[preferredIndex % PROJECT_COLORS.length],
      colorIndex: preferredIndex,
    };
  }
  if (typeof preferredColor === 'string' && preferredColor.trim()) {
    return { color: preferredColor.trim(), colorIndex: null };
  }
  let colorIndex = 0;
  while (used.has(colorIndex)) colorIndex += 1;
  return {
    color: PROJECT_COLORS[colorIndex % PROJECT_COLORS.length],
    colorIndex,
  };
}

function canonicalRecord(input, slug, projectPath, role, projects) {
  const selectedColor = nextColor(projects, input.color, input.colorIndex);
  const record = {
    id: input.projectId || freshProjectId(),
    settings: { dispatchWithoutHumanApproval: false },
    path: projectPath,
    display_name: String(input.displayName || slug).trim() || slug,
    context_dir: String(input.contextDir || 'context').trim() || 'context',
    completion_log: String(input.completionLog || 'COMPLETION_LOG.md').trim() || 'COMPLETION_LOG.md',
    status: String(input.status || 'active').trim() || 'active',
    progress: Number.isFinite(input.progress) ? input.progress : 0,
    nextPromptNumber: 1,
    handoffDefaultMode: input.handoffDefaultMode || 'inherit',
    role,
    color: selectedColor.color,
    createdAt: new Date().toISOString(),
    memtraceRepoId: typeof input.memtraceRepoId === 'string' && input.memtraceRepoId.trim()
      ? input.memtraceRepoId.trim()
      : null,
  };
  if (selectedColor.colorIndex !== null) record.colorIndex = selectedColor.colorIndex;
  if (input.type !== undefined) record.type = input.type;
  if (input.stack !== undefined) record.stack = input.stack;
  if (input.icon !== undefined) record.icon = input.icon;
  if (input.tags !== undefined) record.tags = [...input.tags];
  if (input.hiddenUntilBuilt !== undefined) record.hiddenUntilBuilt = input.hiddenUntilBuilt === true;
  // Every registered project must carry an explicit publish decision. A newly
  // scaffolded project starts local-only (commit-only) unless its caller has
  // explicitly supplied a different valid policy. This records the decision in
  // config instead of silently relying on normalizeGitPublishPolicy's fallback.
  // Cross-node imports continue to retain the source node's supplied policy.
  const importedPublishMode = typeof input.gitPublish === 'string'
    ? input.gitPublish
    : input.gitPublish?.mode;
  if (Object.values(GIT_PUBLISH_MODES).includes(importedPublishMode)) {
    record.gitPublish = { ...(typeof input.gitPublish === 'object' ? input.gitPublish : {}), mode: importedPublishMode };
  } else {
    record.gitPublish = { mode: GIT_PUBLISH_MODES.COMMIT_ONLY };
  }
  if (typeof input.sourceNode === 'string' && input.sourceNode.trim()) record.sourceNode = input.sourceNode.trim();
  if (typeof input.sourceNodeId === 'string' && input.sourceNodeId.trim()) record.sourceNodeId = input.sourceNodeId.trim();
  reconcileProjectWorktreeScaffold(record, { scaffoldWhenMissing: true, slug });
  if (input.workspaceBranch != null && String(input.workspaceBranch).trim()) {
    record.settings.worktree.workspaceBranch = String(input.workspaceBranch).trim().replace(/^refs\/heads\//, '');
  }
  return record;
}

function canonicalExistingRecord(input, slug, projectPath, role, projects, existing) {
  const defaults = canonicalRecord({
    ...input,
    projectId: existing.id || input.projectId,
    displayName: existing.display_name || input.displayName,
    color: existing.color,
    colorIndex: existing.colorIndex,
    memtraceRepoId: existing.memtraceRepoId,
  }, slug, projectPath, normalizeProjectRole(existing.role) || role, projects);
  const record = { ...defaults, ...existing, path: projectPath };
  reconcileProjectWorktreeScaffold(record, { scaffoldWhenMissing: true, slug });
  return record;
}

function projectGitState(state, {
  provenance = null,
  setupAttemptedAt = new Date().toISOString(),
  setupAttemptId = null,
  initialCommitSha = null,
  initialCommitTreeHash = null,
  attemptStartedAt = null,
  attemptWindowEnd = null,
  initSucceeded = null,
  initialCommitSucceeded = null,
  failureStage = null,
  failureReason = null,
  setupRetryable = false,
  remotes = [],
  primaryRemote = null,
  branch = null, repositoryRoot = null, commonDir = null, projectRelativePath = null, head = null,
} = {}) {
  return {
    state,
    ...(repositoryRoot ? { repositoryRoot, commonDir, projectRelativePath, head } : {}),
    provenance,
    setupAttemptId,
    initialCommitSha,
    initialCommitTreeHash,
    attemptStartedAt,
    attemptWindowEnd,
    initSucceeded,
    initialCommitSucceeded,
    setupAttemptedAt,
    failureStage,
    failureReason,
    setupRetryable,
    remotes,
    primaryRemote,
    branch,
  };
}

function discoveryGitState(classification, setupAttemptedAt) {
  switch (classification) {
    case 'parent_repo':
      return projectGitState('nested_parent_repo', { setupAttemptedAt, setupRetryable: true });
    case 'git_unavailable':
      return projectGitState('unavailable', {
        setupAttemptedAt,
        failureStage: 'discovery',
        failureReason: 'Git executable is unavailable.',
        setupRetryable: true,
      });
    case 'malformed':
      return projectGitState('malformed', {
        setupAttemptedAt,
        failureStage: 'discovery',
        failureReason: 'Git metadata could not be read.',
        setupRetryable: false,
      });
    case 'no_repo':
      return projectGitState('no_repo', { setupAttemptedAt, setupRetryable: true });
    default:
      return projectGitState('failed', {
        setupAttemptedAt,
        failureStage: 'discovery',
        failureReason: 'Git repository discovery failed.',
        setupRetryable: true,
      });
  }
}

function gitRegistrationMessage(git) {
  if (git?.state === 'initialized_committed') return GIT_REGISTRATION_MESSAGES.initialized_committed;
  if (git?.failureStage === 'secret_gate') {
    return "Project created — Orbit started local version history but didn't make the first save. Some files may contain credentials, generated data, or machine-specific settings. Review them before retrying.";
  }
  if (git?.failureStage === 'index_busy') {
    return "Project created — Orbit didn't start version history because some files are already staged. Your staged changes were left untouched. Finish or unstage them, then try again.";
  }
  if (git?.failureStage === 'user_history') {
    return "Project created — Orbit found version history was already started after setup began. Orbit kept that history and didn't create another first commit.";
  }
  if (git?.state === 'initialized_uncommitted') {
    return "Project created — Orbit started local version history but couldn't make the first save. This can be retried later.";
  }
  if (git?.state === 'failed' && git?.failureStage?.startsWith('init')) {
    return git.setupRetryable
      ? "Project created — Orbit couldn't start local version history. Orbit recorded what went wrong so this can be retried later."
      : "Project created — Orbit couldn't start local version history. Orbit recorded what went wrong.";
  }
  return GIT_REGISTRATION_MESSAGES[git?.state] || null;
}

function patchRegistrationGit(slug, nextGit) {
  return patchProject(slug, (current) => {
    const currentGit = current.git && typeof current.git === 'object' ? current.git : null;
    if (currentGit?.provenance === 'orbit_init') return { git: currentGit };
    if (currentGit?.state === 'adopted' && nextGit.state !== 'adopted') return { git: currentGit };
    if (currentGit?.state === 'adopted' && nextGit.state === 'adopted') {
      return {
        git: {
          ...nextGit,
          provenance: 'adopted',
          setupAttemptedAt: currentGit.setupAttemptedAt || nextGit.setupAttemptedAt,
        },
      };
    }
    return { git: nextGit };
  });
}

function patchOrbitGit(slug, changes) {
  return patchProject(slug, (current) => {
    const currentGit = current.git && typeof current.git === 'object' ? current.git : {};
    if (currentGit.state === 'initialized_committed' && changes.state !== 'initialized_committed') {
      return { git: currentGit };
    }
    return {
      git: {
        ...currentGit,
        ...changes,
        provenance: changes.provenance || currentGit.provenance || 'orbit_init',
      },
    };
  });
}

async function populatePushUpstreamTarget(slug, projectPath, git) {
  const current = getProject(slug);
  if (current?.gitPublish?.mode !== GIT_PUBLISH_MODES.PUSH_UPSTREAM) return current;
  const metadata = await resolveProjectGitPublishMetadata(projectPath, {
    existing: {
      remote: current.gitPublish.remote || git?.primaryRemote,
      branch: current.gitPublish.branch || git?.branch,
    },
  });
  if (!metadata.ok) return current;
  return patchProject(slug, (latest) => {
    const gitPublish = latest?.gitPublish && typeof latest.gitPublish === 'object' ? latest.gitPublish : {};
    if (gitPublish.mode !== GIT_PUBLISH_MODES.PUSH_UPSTREAM) return {};
    const remote = String(gitPublish.remote || '').trim() || metadata.remote;
    const branch = String(gitPublish.branch || '').trim().replace(/^refs\/heads\//, '') || metadata.branch;
    return {
      gitPublish: {
        ...gitPublish,
        ...(remote ? { remote } : {}),
        ...(branch ? { branch } : {}),
      },
    };
  });
}

function finalizationResult(slug, registrationId, git) {
  const setup = projectGitSetupPresentation(git);
  return {
    status: setup.setupReady ? 'succeeded' : 'needs_action',
    slug,
    registrationId,
    gitState: git?.state || null,
    ...setup,
  };
}

export function projectGitSetupPresentation(git) {
  const setupReady = ['adopted', 'initialized_committed'].includes(git?.state)
    || (git?.state === 'nested_parent_repo' && Boolean(git?.head));
  const reason = sanitizeGitFailure(git?.failureReason || (git?.state === 'nested_parent_repo'
    ? 'Git belongs to a folder above this project. Orbit left that repository unchanged.'
    : 'The project has no usable first commit yet.'));
  const fixes = {
    commit_identity: 'Enter your name and email below, then save your Git identity and retry. These settings apply to all your Git projects.',
    secret_gate: 'Remove credentials from the candidate files or exclude those files in .gitignore, then retry setup.',
    index_busy: 'Finish or unstage your staged changes, then retry setup.',
    stage: 'Review the files and ignore generated folders to reduce the paths Git must stage, then retry setup.',
    stage_timeout: 'Close applications locking project files and ignore generated folders, then retry setup.',
    gitignore_write: 'Make the project folder and .gitignore writable, then retry setup.',
    discovery: 'Install Git or repair this folder’s Git repository, then retry setup.',
  };
  return {
    setupReady,
    gitState: git?.state || null,
    failureStage: git?.failureStage || null,
    message: setupReady ? gitRegistrationMessage(git)
      : `Project setup needs attention. ${reason}`,
    fix: setupReady ? null : git?.state === 'nested_parent_repo'
      ? 'Create the first commit in the parent repository or repair its Git metadata, then retry setup.'
      : fixes[git?.failureStage] || 'Check Git’s configuration and file permissions, or make the first commit in Git, then retry setup.',
  };
}

export async function getProjectGitSetupStatus(slug) {
  const pending = [...pendingSettlements.values()].find(entry => entry.slug === slug);
  if (pending) await pending.settlement;
  const project = getProject(slug);
  if (!project) throw new Error('Project not found.');
  if (project.role === 'build-only') return { setupReady: true, message: 'Build-only project added.' };
  const capability = await getGitCapability({ directory: project.path, refresh: false });
  const adoptedIdentityOptional = capability.cause === 'identity_missing'
    && ['adopted', 'nested_parent_repo'].includes(project.git?.state);
  if (!capability.ready && !adoptedIdentityOptional) return { setupReady: false, capability, failureStage: capability.cause,
    message: capability.message, fix: capability.cause === 'identity_missing'
      ? 'Save your Git name and email, then retry project setup.' : 'Check Git again, then retry project setup.' };
  if (project.git?.state === 'nested_parent_repo') {
    const proof = await readOrbitHeadProof(project.path);
    return projectGitSetupPresentation({ ...project.git, head: proof.exists ? proof.sha : null });
  }
  return projectGitSetupPresentation(project.git);
}

export function isProjectGitSetupPending(slug) {
  return [...pendingSettlements.values()].some(entry => entry.slug === slug);
}

export async function retryProjectGitSetup(slug) {
  const project = getProject(slug);
  if (!project?.path) throw new Error('Project not found.');
  const pending = [...pendingSettlements.values()].find(entry => entry.slug === slug);
  if (pending) await pending.settlement;
  else await launchFinalization({ slug, source: PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT,
    registrationId: randomUUID(), finalize: finalizeProjectRegistration });
  return getProjectGitSetupStatus(slug);
}

function orbitAttemptState(attempt, previousGit = null) {
  return projectGitState('initialized_uncommitted', {
    provenance: 'orbit_init',
    setupAttemptedAt: attempt.attemptStartedAt,
    setupAttemptId: attempt.setupAttemptId,
    attemptStartedAt: attempt.attemptStartedAt,
    attemptWindowEnd: attempt.attemptWindowEnd,
    initialCommitSha: previousGit?.initialCommitSha || null,
    initialCommitTreeHash: previousGit?.initialCommitTreeHash || null,
    initSucceeded: previousGit?.initSucceeded ?? null,
    initialCommitSucceeded: false,
    setupRetryable: true,
  });
}

async function settleOrbitInitialization(slug, registrationId, entry, previousGit) {
  const retry = previousGit?.provenance === 'orbit_init';
  const attempt = createOrbitGitAttempt();
  let attempted;
  try {
    attempted = patchOrbitGit(slug, orbitAttemptState(attempt, previousGit))?.git;
  } catch {
    const fallback = projectGitState('failed', {
      provenance: 'orbit_init',
      setupAttemptedAt: attempt.attemptStartedAt,
      setupAttemptId: attempt.setupAttemptId,
      attemptStartedAt: attempt.attemptStartedAt,
      attemptWindowEnd: attempt.attemptWindowEnd,
      failureStage: 'init_transient',
      failureReason: 'Orbit could not record the Git setup attempt.',
      setupRetryable: true,
      initSucceeded: false,
      initialCommitSucceeded: false,
    });
    return finalizationResult(slug, registrationId, fallback);
  }

  let initialization;
  try {
    initialization = await initializeProjectGit(entry.projectPath, {
      retry,
      seedTreeHash: previousGit?.initialCommitTreeHash || null,
      onPreparedTreeHash: async (treeHash) => {
        patchOrbitGit(slug, {
          initialCommitTreeHash: treeHash,
          initSucceeded: true,
          initialCommitSucceeded: false,
        });
      },
      requiredPaths: entry.requiredInitialCommitPaths || [],
    });
  } catch {
    initialization = {
      state: 'initialized_uncommitted',
      initSucceeded: true,
      initialCommitSucceeded: false,
      failureStage: 'stage',
      failureReason: 'Orbit could not safely finish local Git setup.',
      setupRetryable: true,
    };
  }

  // Registration seeded the writer gate while this folder had no .git, and the
  // gate remembered that as a definitive 'missing-dot-git' identity failure.
  // Nothing cleared it, so the first finished run in every new project was
  // refused at publication (identity_contradiction / missing-dot-git). Git now
  // exists: re-resolve the identity before any run can reach publication.
  if (initialization.initSucceeded) {
    try {
      const refreshed = await refreshPublicationWriterLaneForConfiguredProject({ project: slug, repositoryPath: entry.projectPath });
      if (refreshed?.ok !== true && refreshed?.skipped !== true) {
        log(`[project-registration] ${slug}: publication identity refresh after Git setup failed: ${refreshed?.reason || refreshed?.result || 'unknown'}`);
      }
    } catch (error) {
      log(`[project-registration] ${slug}: publication identity refresh after Git setup failed: ${error?.message || error}`);
    }
  }

  const nextGit = {
    ...attempted,
    ...initialization,
    provenance: 'orbit_init',
    setupAttemptId: attempt.setupAttemptId,
    attemptStartedAt: attempt.attemptStartedAt,
    attemptWindowEnd: attempt.attemptWindowEnd,
    initialCommitSha: initialization.initialCommitSha || attempted.initialCommitSha || null,
    initialCommitTreeHash: initialization.initialCommitTreeHash
      || getProject(slug)?.git?.initialCommitTreeHash
      || attempted.initialCommitTreeHash
      || null,
    remotes: [],
    primaryRemote: null,
  };

  try {
    const project = patchOrbitGit(slug, nextGit);
    await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || nextGit);
    return finalizationResult(slug, registrationId, project?.git || nextGit);
  } catch {
    if (initialization.state === 'initialized_committed') {
      const stored = getProject(slug)?.git;
      const proof = await readOrbitHeadProof(entry.projectPath);
      if (orbitHeadMatchesAttempt(proof, stored)) {
        try {
          const project = patchOrbitGit(slug, {
            ...nextGit,
            initialCommitSha: proof.sha,
            initialCommitTreeHash: proof.treeHash,
            branch: proof.branch,
          });
          return finalizationResult(slug, registrationId, project?.git || nextGit);
        } catch {
          return finalizationResult(slug, registrationId, {
            ...stored,
            state: 'initialized_uncommitted',
            failureStage: 'commit',
            failureReason: 'The initial commit succeeded but Orbit could not record it.',
            setupRetryable: true,
          });
        }
      }
    }
    return finalizationResult(slug, registrationId, {
      ...nextGit,
      state: 'initialized_uncommitted',
      failureStage: 'commit',
      failureReason: 'Orbit could not record the local Git result.',
      setupRetryable: true,
    });
  }
}

async function runProjectRegistrationFinalization(slug, registrationId, entry) {
  if (getProject(slug)?.role === 'build-only') return { status: 'succeeded', setupReady: true, slug, registrationId };
  const setupAttemptedAt = new Date().toISOString();
  const storedGit = getProject(slug)?.git;

  if (storedGit?.state === 'adopted') {
    const proof = await readOrbitHeadProof(entry.projectPath);
    if (!proof.exists) return settleOrbitInitialization(slug, registrationId, entry, storedGit);
    await populatePushUpstreamTarget(slug, entry.projectPath, storedGit);
    return finalizationResult(slug, registrationId, storedGit);
  }
  if (storedGit?.state === 'initialized_committed') {
    await gitCommitExists(entry.projectPath, storedGit.initialCommitSha);
    await populatePushUpstreamTarget(slug, entry.projectPath, storedGit);
    return finalizationResult(slug, registrationId, storedGit);
  }

  const discovery = await discoverProjectGit(entry.projectPath);
  const freshScaffold = FRESH_SCAFFOLD_SOURCES.has(entry.source);
  if (discovery.classification === 'parent_repo') {
    const authority = projectRepositoryBoundary(entry.projectPath);
    const proof = await readOrbitHeadProof(entry.projectPath);
    const adoption = await readProjectGitAdoption(entry.projectPath);
    const nested = projectGitState('nested_parent_repo', { ...authority, setupAttemptedAt,
      head: proof.exists ? proof.sha : null, branch: proof.branch,
      remotes: adoption.remotes || [], primaryRemote: adoption.primaryRemote || null });
    const project = patchRegistrationGit(slug, nested);
    await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || nested);
    return finalizationResult(slug, registrationId, project?.git || nested);
  }

  if (storedGit?.provenance === 'orbit_init' && discovery.classification === 'repo_at_root') {
    const proof = await readOrbitHeadProof(entry.projectPath);
    if (proof.exists) {
      if (orbitHeadMatchesAttempt(proof, storedGit)) {
        const project = patchOrbitGit(slug, {
          state: 'initialized_committed',
          initSucceeded: true,
          initialCommitSucceeded: true,
          initialCommitSha: proof.sha,
          initialCommitTreeHash: proof.treeHash,
          branch: proof.branch,
          failureStage: null,
          failureReason: null,
          setupRetryable: false,
        });
        await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || storedGit);
        return finalizationResult(slug, registrationId, project?.git || storedGit);
      }
      const deferred = projectGitState('adopted', {
        provenance: 'adopted',
        setupAttemptedAt: storedGit.setupAttemptedAt || setupAttemptedAt,
        failureStage: 'user_history',
        failureReason: 'Existing user history was preserved.',
        setupRetryable: false,
        branch: proof.branch,
      });
      const project = patchOrbitGit(slug, deferred);
      await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || deferred);
      return finalizationResult(slug, registrationId, project?.git || deferred);
    }
    return settleOrbitInitialization(slug, registrationId, entry, storedGit);
  }

  if (discovery.classification === 'no_repo') {
    return settleOrbitInitialization(slug, registrationId, entry, storedGit);
  }

  if (freshScaffold && discovery.classification === 'repo_at_root') {
    const proof = await readOrbitHeadProof(entry.projectPath);
    if (!proof.exists) return settleOrbitInitialization(slug, registrationId, entry, storedGit);
    const deferred = projectGitState('adopted', {
      provenance: 'adopted',
      setupAttemptedAt,
      failureStage: 'user_history',
      failureReason: 'Existing user history was preserved.',
      setupRetryable: false,
      branch: proof.branch,
    });
    const project = patchRegistrationGit(slug, deferred);
    await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || deferred);
    return finalizationResult(slug, registrationId, project?.git || deferred);
  }

  let nextGit;
  if (discovery.classification === 'repo_at_root') {
    const proof = await readOrbitHeadProof(entry.projectPath);
    if (!proof.exists) return settleOrbitInitialization(slug, registrationId, entry, storedGit);
    const adoption = await readProjectGitAdoption(entry.projectPath);
    nextGit = adoption.ok
      ? projectGitState('adopted', {
          provenance: 'adopted',
          setupAttemptedAt,
          remotes: adoption.remotes,
          primaryRemote: adoption.primaryRemote,
          branch: adoption.branch,
        })
      : projectGitState('failed', {
          setupAttemptedAt,
          failureStage: 'adoption',
          failureReason: adoption.failureReason,
          setupRetryable: true,
        });
  } else {
    nextGit = discoveryGitState(discovery.classification, setupAttemptedAt);
  }

  const project = patchRegistrationGit(slug, nextGit);
  await populatePushUpstreamTarget(slug, entry.projectPath, project?.git || nextGit);
  const effectiveGit = project?.git || nextGit;
  return finalizationResult(slug, registrationId, effectiveGit);
}

export function finalizeProjectRegistration(slug, registrationId) {
  const entry = pendingSettlements.get(registrationId);
  const project = entry ? getProject(slug) : null;
  if (!project?.path) return { status: 'succeeded', slug, registrationId };
  return runProjectRegistrationFinalization(slug, registrationId, {
    ...entry,
    projectPath: project.path,
  });
}

function launchFinalization({ slug, source, registrationId, projectPath, finalize, beforeFinalize = null }) {
  let resolveSettlement;
  const settlement = new Promise((resolvePromise) => { resolveSettlement = resolvePromise; });
  const entry = { slug, source, projectPath, settlement, launch: null };
  pendingSettlements.set(registrationId, entry);

  entry.launch = Promise.resolve()
    .then(async () => {
      if (typeof beforeFinalize === 'function') {
        const prepared = await beforeFinalize({ slug, projectPath });
        if (Array.isArray(prepared?.requiredInitialCommitPaths)) {
          entry.requiredInitialCommitPaths = prepared.requiredInitialCommitPaths;
        }
      }
      return finalize(slug, registrationId);
    })
    .then(
      (result) => ({ status: 'succeeded', slug, source, registrationId, result }),
      (error) => {
        log(`[registration] Finalization failed for ${slug} (${registrationId}): ${error?.message || error}`);
        return { status: 'failed', slug, source, registrationId, error: error?.message || String(error) };
      },
    )
    .then((terminal) => {
      resolveSettlement(terminal);
      pendingSettlements.delete(registrationId);
      return terminal;
    });

  return settlement;
}

/**
 * Canonical phase-one registration. Callers provide facts, never a pre-built
 * config record. If phase one fails after files are ready, files remain in place
 * and this error reaches the caller; the coordinator never deletes user data.
 */
export function registerProject(input, { finalize = finalizeProjectRegistration, beforeFinalize = null } = {}) {
  if (typeof finalize !== 'function') throw new TypeError('Registration finalizer must be a function');
  const normalized = validateInput(input);
  const registrationId = `registration_${randomUUID()}`;
  const record = mutateConfig((config) => {
    if (!config.projects || typeof config.projects !== 'object') config.projects = {};
    const requestedProjectId = input.projectId || null;
    const retiredProjectIds = new Set(Array.isArray(config.retiredProjectIds) ? config.retiredProjectIds : []);
    if (requestedProjectId && retiredProjectIds.has(requestedProjectId)) {
      throw new Error(`Project ID '${requestedProjectId}' has been retired and cannot be registered.`);
    }
    const existing = config.projects[normalized.slug];
    if (existing) {
      if (existing.id && retiredProjectIds.has(existing.id)) {
        throw new Error(`Project ID '${existing.id}' has been retired and cannot be registered.`);
      }
      if (existing.path && comparablePath(existing.path) === comparablePath(normalized.path)) {
        const canonical = canonicalExistingRecord(
          input,
          normalized.slug,
          normalized.path,
          normalized.role,
          config.projects,
          existing,
        );
        ensureProjectAuthorityRecord(canonical, {
          slug: normalized.slug,
          authority: currentProjectAuthorityContext(),
          preferredRegistrationId: registrationId,
        });
        config.projects[normalized.slug] = canonical;
        return canonical;
      }
      throw new Error(`Project '${normalized.slug}' is already registered at a different path.`);
    }

    const requestedPath = comparablePath(normalized.path);
    for (const [otherSlug, otherProject] of Object.entries(config.projects)) {
      if (!otherProject?.path) continue;
      const otherPath = comparablePath(otherProject.path);
      if (requestedPath === otherPath) {
        throw new Error(`Project path is already registered as '${otherSlug}'.`);
      }
      if (requestedPath.startsWith(otherPath + sep)) {
        throw new Error(`Path is inside existing project at ${resolve(otherProject.path)}`);
      }
    }

    const next = canonicalRecord(input, normalized.slug, normalized.path, normalized.role, config.projects);
    ensureProjectAuthorityRecord(next, {
      slug: normalized.slug,
      authority: currentProjectAuthorityContext(),
      preferredRegistrationId: registrationId,
    });
    config.projects[normalized.slug] = next;
    return next;
  }).result;

  // Keep the running writer-gate runtime in lockstep with the config write.
  // This is deliberately synchronous: a newly registered existing repository
  // must not expose a first-prompt window before its durable lane is present.
  // Fresh scaffolds without Git are remembered by the runtime and provisioned
  // by the configured-project fallback once initialization has completed.
  seedPublicationWriterLaneForConfiguredProject({
    project: normalized.slug,
    repositoryPath: record.path,
  });

  const settlement = launchFinalization({
    slug: normalized.slug,
    source: input.source,
    registrationId,
    projectPath: record.path,
    finalize,
    beforeFinalize,
  });
  return { record, registrationId, settlement };
}

export function getPendingRegistrationSettlementCountForTests() {
  return pendingSettlements.size;
}
