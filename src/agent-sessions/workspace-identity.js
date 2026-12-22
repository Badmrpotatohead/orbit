// ─── Agent Sessions — workspace identity ─────────────────────────────────────
// Spec v0.4 section 9.1: "A path string alone is never a Project Access proof."
//
// Agent Sessions run in the developer's LIVE project tree, so the thing an access
// profile is granted over has to be identified by something the filesystem can
// confirm, not by the string the UI happened to display. Between the moment a
// grant is confirmed and the moment a child process is spawned, a same-user actor
// can rename the directory, swap it for a junction or symlink, remount the volume,
// or Orbit itself can remap the project — and every one of those leaves the path
// string identical while changing what the agent will actually write to.
//
// The identity captured here is the tuple the spec's durable model requires:
//
//   canonicalRoot         absolute, normalised, NO symlink resolution applied
//   realRoot              fully resolved path, recorded so a divergence is visible
//   traversesLink         true when the two differ, i.e. some component is a link
//   volumeId              st_dev — on Windows the volume serial number
//   rootObjectId          st_ino — on Windows the 64-bit NTFS file index
//   projectMappingRevision  the Orbit-side mapping revision the grant was cut from
//
// volumeId + rootObjectId is the pair that actually survives a rename: renaming a
// directory does not change its file index, and swapping in a different directory
// at the same path DOES. Comparing that pair is how revalidation distinguishes
// "the user renamed their project folder" from "something else is here now".
//
// Everything is captured with bigint stats. Windows file indices exceed 2^53, so
// the default Number-typed st_ino silently collides — which would make the single
// strongest substitution check quietly useless.

import { lstatSync, statSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve as resolvePath, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export const WORKSPACE_IDENTITY_RESULTS = Object.freeze({
  MATCH: 'match',
  RENAMED: 'renamed',
  SUBSTITUTED: 'substituted',
  VOLUME_CHANGED: 'volume_changed',
  MISSING: 'missing',
  NOT_A_DIRECTORY: 'not_a_directory',
  LINK_INTRODUCED: 'link_introduced',
  MAPPING_CHANGED: 'mapping_changed',
  UNKNOWN: 'unknown',
});

function normaliseRoot(rootPath) {
  const text = String(rootPath || '');
  if (!text) throw new Error('workspace-root-required');
  if (!isAbsolute(text)) throw new Error('workspace-root-must-be-absolute');
  // Trailing separators make two spellings of the same directory compare unequal.
  const resolved = resolvePath(text);
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

function readRealRoot(canonicalRoot) {
  try {
    const real = realpathSync.native(canonicalRoot);
    return real.length > 1 && real.endsWith(sep) ? real.slice(0, -1) : real;
  } catch {
    return null;
  }
}

/**
 * Capture a workspace identity for a live project root.
 *
 * Throws only for a caller error (missing/relative path). A filesystem problem is
 * returned as `{ ok: false, reason }` so the launch path can present it rather
 * than crash.
 */
export function resolveWorkspaceIdentity(rootPath, { projectMappingRevision = null, identityId = null } = {}) {
  const canonicalRoot = normaliseRoot(rootPath);

  let link;
  try {
    link = lstatSync(canonicalRoot, { bigint: true });
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'workspace-root-missing' : 'workspace-root-unreadable' };
  }
  // A symlink or reparse point AT the root is refused outright rather than
  // silently followed: the grant would then name one object and the child would
  // open another.
  if (link.isSymbolicLink()) {
    return { ok: false, reason: 'workspace-root-is-a-link' };
  }

  let stat;
  try {
    stat = statSync(canonicalRoot, { bigint: true });
  } catch {
    return { ok: false, reason: 'workspace-root-unreadable' };
  }
  if (!stat.isDirectory()) return { ok: false, reason: 'workspace-root-not-a-directory' };

  const realRoot = readRealRoot(canonicalRoot);
  return {
    ok: true,
    identity: Object.freeze({
      identityId: String(identityId || randomUUID()),
      revision: 1,
      canonicalRoot,
      realRoot,
      // A link anywhere along the path is recorded, never silently accepted. The
      // profile layer decides what to do with it: Project Access refuses,
      // Full Access displays it.
      traversesLink: realRoot != null && realRoot !== canonicalRoot,
      volumeId: stat.dev.toString(),
      rootObjectId: stat.ino.toString(),
      projectMappingRevision: projectMappingRevision == null ? null : String(projectMappingRevision),
      capturedAt: new Date().toISOString(),
    }),
  };
}

/**
 * Revalidate a previously captured identity. Called before spawn, before input is
 * enabled, and before reattach — the three moments the spec names.
 *
 * Returns a closed classification rather than a boolean, because the launch path
 * treats "the user renamed the folder" and "a different directory is mounted
 * here" very differently.
 */
export function revalidateWorkspaceIdentity(identity, { projectMappingRevision = undefined } = {}) {
  if (!identity || typeof identity !== 'object') {
    return { ok: false, result: WORKSPACE_IDENTITY_RESULTS.UNKNOWN, reason: 'workspace-identity-absent' };
  }

  if (projectMappingRevision !== undefined) {
    const expected = identity.projectMappingRevision == null ? null : String(identity.projectMappingRevision);
    const observed = projectMappingRevision == null ? null : String(projectMappingRevision);
    if (expected !== observed) {
      return {
        ok: false,
        result: WORKSPACE_IDENTITY_RESULTS.MAPPING_CHANGED,
        reason: 'workspace-project-mapping-changed',
        observed: { projectMappingRevision: observed },
      };
    }
  }

  const canonicalRoot = identity.canonicalRoot;
  let link;
  try {
    link = lstatSync(canonicalRoot, { bigint: true });
  } catch (error) {
    return {
      ok: false,
      result: error?.code === 'ENOENT' ? WORKSPACE_IDENTITY_RESULTS.MISSING : WORKSPACE_IDENTITY_RESULTS.UNKNOWN,
      reason: 'workspace-root-unreadable',
    };
  }
  if (link.isSymbolicLink()) {
    return {
      ok: false,
      result: WORKSPACE_IDENTITY_RESULTS.LINK_INTRODUCED,
      reason: 'workspace-root-became-a-link',
    };
  }

  let stat;
  try {
    stat = statSync(canonicalRoot, { bigint: true });
  } catch {
    return { ok: false, result: WORKSPACE_IDENTITY_RESULTS.UNKNOWN, reason: 'workspace-root-unreadable' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, result: WORKSPACE_IDENTITY_RESULTS.NOT_A_DIRECTORY, reason: 'workspace-root-not-a-directory' };
  }

  const observed = {
    volumeId: stat.dev.toString(),
    rootObjectId: stat.ino.toString(),
    realRoot: readRealRoot(canonicalRoot),
  };

  if (observed.volumeId !== String(identity.volumeId)) {
    return {
      ok: false,
      result: WORKSPACE_IDENTITY_RESULTS.VOLUME_CHANGED,
      reason: 'workspace-volume-changed',
      observed,
    };
  }
  if (observed.rootObjectId !== String(identity.rootObjectId)) {
    return {
      ok: false,
      result: WORKSPACE_IDENTITY_RESULTS.SUBSTITUTED,
      reason: 'workspace-root-object-substituted',
      observed,
    };
  }
  // Same volume and same root object, but the fully-resolved path moved: the
  // directory was renamed (or a junction along the path was retargeted at a
  // different name for the same object). The grant's displayed path is now wrong.
  if (observed.realRoot !== identity.realRoot) {
    return {
      ok: false,
      result: WORKSPACE_IDENTITY_RESULTS.RENAMED,
      reason: 'workspace-root-renamed',
      observed,
    };
  }
  if (!identity.traversesLink && observed.realRoot != null && observed.realRoot !== canonicalRoot) {
    return {
      ok: false,
      result: WORKSPACE_IDENTITY_RESULTS.LINK_INTRODUCED,
      reason: 'workspace-path-now-traverses-a-link',
      observed,
    };
  }

  return { ok: true, result: WORKSPACE_IDENTITY_RESULTS.MATCH, reason: 'workspace-identity-match', observed };
}

/**
 * Is this identity acceptable for the named profile?
 *
 * Project Access claims a scope, so any identity anomaly blocks it. Full Access
 * claims no containment, but a mismatch still blocks NEW INPUT, because the badge
 * would otherwise name a workspace the process is not actually operating in.
 */
export function workspaceIdentityAdmits(profileKind, revalidation) {
  if (revalidation?.ok) return { admits: true, reason: 'workspace-identity-match' };
  const result = revalidation?.result || WORKSPACE_IDENTITY_RESULTS.UNKNOWN;
  return {
    admits: false,
    reason: profileKind === 'project_access'
      ? `project-access-blocked:${result}`
      : `full-access-input-blocked:${result}`,
    // Full Access never claims containment, so the honest remedy differs: the user
    // may correct the displayed workspace or start a separately confirmed Session.
    remedy: profileKind === 'project_access' ? 'reconfirm-project-access' : 'correct-workspace-or-new-session',
  };
}
