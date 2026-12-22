// ============================================================
// Orbit — Agent Sessions: which node owns this Session
// ============================================================
// A Linux project's agent runs where its authority lives. That sentence is the whole
// module: given a folder the operator chose, answer WHICH Orbit node is entitled to
// spawn a coding agent in it, and refuse by name when no node is.
//
// WHY THIS EXISTS AT ALL. Agent Sessions were written when there was exactly one place
// an agent could run — this computer — so the launch route resolves a Windows binary,
// reads Windows config directories, and spawns locally. Orbit has since grown the WSL
// node: a real Orbit process inside the distro (ORBIT_NODE_MODE=wsl-node) with its own
// Linux ORBIT_CONFIG_DIR, its own stable node id, its own credential broker, and project
// authority over Linux paths. Queue runs already spawn Claude/Codex/AGY natively there.
// Agent Sessions did not, so a Linux project chosen in New chat was either handed to the
// Windows CLI as a UNC path or refused with no explanation of who could have run it.
//
// THE ONE RULE THAT IS NOT NEGOTIABLE.
//
//   Orbit never reaches into a distro from Windows to start an agent.
//
// Not `wsl.exe claude`, not a `\\wsl$\...` working directory handed to a Windows binary.
// Both are rejected here by name rather than left to fail later, and for two independent
// reasons. The first is authority: the WSL node holds the project lease and the vendor
// login, and a Windows-side spawn would be a second writer to a project one node is
// supposed to own. The second is truth: a `\\wsl$` path is a 9p share, the WSL node's own
// path policy already refuses drvfs/9p roots (project-authority.js), and an agent working
// through it would be editing the same files under a different identity with different
// permissions and different line endings. `isWindowsInteropWslPath` is the guard, and it
// is deliberately generous about what counts.
//
// WHAT THIS MODULE IS NOT. It resolves ownership; it does not launch, does not attach,
// does not decide whether a runner is installed anywhere. Readiness is per node and lives
// in node-link.js because it has to be fetched. Keeping the decision pure — projections
// and a node roster in, a decision out — is what lets every refusal be tested without a
// distro, which matters because a refusal nobody can reproduce is a refusal nobody fixes.

/** The capability a node must advertise before it may be asked to host a Session. */
export const AGENT_SESSIONS_NODE_CAPABILITY = 'agent-sessions-node-v1';

/**
 * Every way this can say no.
 *
 * Named rather than free text because two different surfaces render them — the New chat
 * sheet before "Agree and start", and the session chrome mid-run — and a reason the sheet
 * can match on is a reason the sheet can explain. `message` takes the node label so the
 * sentence names the machine the operator is actually waiting on.
 */
export const OWNER_REFUSALS = Object.freeze({
  WORKSPACE_ROOT_REQUIRED: 'workspace-root-required',
  WINDOWS_INTEROP_WSL_PATH: 'windows-interop-wsl-path',
  OWNER_NODE_UNKNOWN: 'owner-node-unknown',
  OWNER_NODE_OFFLINE: 'owner-node-offline',
  OWNER_NODE_LACKS_AGENT_SESSIONS: 'owner-node-lacks-agent-sessions',
  OWNER_NODE_UNAVAILABLE: 'owner-node-project-unavailable',
  OWNER_NODE_LEASE_HELD: 'owner-node-authority-lease-held',
  OWNER_NODE_ROUTING_RECOVERY: 'owner-node-routing-recovery',
});

/** Mid-session copy. Deliberately not "ended": the agent is very likely still running. */
export const NODE_UNREACHABLE_STATE = 'node-unreachable';

function nodeName(label) {
  const text = String(label || '').trim();
  return text || 'that node';
}

function refusal(reason, message, extra = {}) {
  return Object.freeze({ refused: true, reason, message, ...extra });
}

/**
 * Does this path reach a WSL filesystem from the Windows side?
 *
 * `\\wsl$\Ubuntu-24.04\home\m\proj` and `\\wsl.localhost\...` are the two shapes Windows
 * mints, and both arrive with either slash direction depending on which layer normalised
 * them, so this checks both. It is intentionally a prefix test rather than a parse: the
 * question is "is Windows about to work inside a distro", and every spelling of yes is a
 * refusal.
 */
export function isWindowsInteropWslPath(value) {
  const text = String(value || '').trim().replace(/\//g, '\\');
  return /^\\\\wsl(\$|\.localhost)\\/i.test(text);
}

/** "Ubuntu-24.04 · /home/m/proj" — the node and the path the agent will actually see. */
export function describeNodePath(nodeLabel, path) {
  const label = String(nodeLabel || '').trim();
  const location = String(path || '').trim();
  if (!label) return location;
  if (!location) return label;
  return `${label} · ${location}`;
}

function normaliseId(value) {
  return String(value || '').trim().toLowerCase();
}

function pathsMatch(candidate, root) {
  // Linux paths are case-sensitive and already canonical by the time a projection
  // carries them (project-snapshot.js re-validates every wsl2 pathDisplay), so an exact
  // match on the folder or a containment match on a subfolder is the whole comparison.
  // Trailing separators are the only normalisation, because a picker adds them.
  const left = String(candidate || '').replace(/\/+$/, '');
  const right = String(root || '').replace(/\/+$/, '');
  if (!left || !right) return false;
  return left === right || right.startsWith(`${left}/`);
}

/**
 * The projection whose project contains this folder, or null.
 *
 * Longest match wins so a project nested inside another resolves to the inner one, which
 * is the folder the operator actually pointed at.
 */
export function findOwningProjection(workspaceRoot, projections = []) {
  let best = null;
  for (const projection of Array.isArray(projections) ? projections : []) {
    if (!pathsMatch(projection?.pathDisplay, workspaceRoot)) continue;
    if (!best || String(projection.pathDisplay).length > String(best.pathDisplay).length) {
      best = projection;
    }
  }
  return best;
}

function rosterEntryFor(nodes, nodeId) {
  const wanted = normaliseId(nodeId);
  if (!wanted) return null;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const candidates = [node?.nodeId, node?.node_id, node?.stableNodeId, node?.authorityNodeId];
    if (candidates.some((value) => normaliseId(value) === wanted)) return node;
  }
  return null;
}

/**
 * Resolve who owns the Session for a chosen folder.
 *
 * Returns one of three shapes, and every caller must handle all three:
 *   { ownerKind: 'desktop', ... }  — spawn locally, exactly as before this existed
 *   { ownerKind: 'wsl', remote: true, ... } — forward the launch to that node
 *   { refused: true, reason, message }      — say so before offering a start button
 *
 * DESKTOP IS THE DEFAULT AND STAYS THE DEFAULT. A folder no projection claims is a
 * desktop folder, because that is what every Session before this change was. Only a path
 * a WSL node has positively claimed goes remote. This asymmetry is the whole compatibility
 * story: nothing about a Windows project's Session changes, including the code path.
 */
export function resolveAgentSessionOwner({
  workspaceRoot,
  localNodeId = null,
  localNodeLabel = 'This machine',
  projections = [],
  nodes = [],
} = {}) {
  const root = String(workspaceRoot || '').trim();
  if (!root) {
    return refusal(
      OWNER_REFUSALS.WORKSPACE_ROOT_REQUIRED,
      'Choose a project folder before starting a Session.',
    );
  }

  // Checked FIRST, before any projection lookup, because this is the failure condition
  // the whole feature exists to prevent and it must not depend on Orbit's registry being
  // complete. An unregistered `\\wsl$` path is still a `\\wsl$` path.
  if (isWindowsInteropWslPath(root)) {
    return refusal(
      OWNER_REFUSALS.WINDOWS_INTEROP_WSL_PATH,
      'That folder lives inside WSL. Orbit runs a Linux project’s agent on its own WSL node, '
      + 'not through a Windows share — choose the project on the node that owns it.',
      { workspaceRoot: root },
    );
  }

  const projection = findOwningProjection(root, projections);
  if (!projection || projection.environment !== 'wsl2') {
    // Either this computer's own folder, or an unregistered one. Both are desktop.
    return Object.freeze({
      ownerKind: 'desktop',
      remote: false,
      ownerNodeId: normaliseId(localNodeId) || null,
      nodeLabel: localNodeLabel,
      workspaceRoot: root,
      displayPath: root,
    });
  }

  const ownerNodeId = normaliseId(projection.authorityNodeId);
  const nodeLabel = String(projection.authorityDisplayLabel || '').trim() || 'the Linux node';
  if (!ownerNodeId) {
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_UNKNOWN,
      `Orbit knows this folder is a Linux project but not which node owns it. `
      + `Reconnect ${nodeName(nodeLabel)} and try again.`,
      { workspaceRoot: root, nodeLabel },
    );
  }

  const entry = rosterEntryFor(nodes, ownerNodeId);
  if (!entry || entry.online === false) {
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_OFFLINE,
      `${nodeName(nodeLabel)} is offline. Start it to run this project’s agent where the project lives.`,
      { workspaceRoot: root, nodeLabel, ownerNodeId },
    );
  }

  const capabilities = Array.isArray(entry.capabilities) ? entry.capabilities : [];
  if (!capabilities.includes(AGENT_SESSIONS_NODE_CAPABILITY)) {
    // Two different truths reach the operator through one refusal, and that is on
    // purpose: the node may be older than this feature, or it may be a current node
    // where Agent Sessions is deliberately withheld (availability.js — the same opt-in
    // flag the desktop honours). Orbit cannot tell those apart from a capability list,
    // and inventing a distinction it cannot observe would be a guess dressed as a fact.
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_LACKS_AGENT_SESSIONS,
      `${nodeName(nodeLabel)} is connected but is not offering Agent Sessions. `
      + `Update Orbit on that node, or enable Agent Sessions there.`,
      { workspaceRoot: root, nodeLabel, ownerNodeId },
    );
  }

  if (projection.availability && projection.availability !== 'available') {
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_UNAVAILABLE,
      `This project is not available on ${nodeName(nodeLabel)} right now.`,
      { workspaceRoot: root, nodeLabel, ownerNodeId, availability: projection.availability },
    );
  }

  if (projection.routingState === 'recovery_required') {
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_ROUTING_RECOVERY,
      `This project is locked on ${nodeName(nodeLabel)} while Orbit finishes moving it between nodes.`,
      { workspaceRoot: root, nodeLabel, ownerNodeId },
    );
  }

  if (projection.leaseHolderNodeId && normaliseId(projection.leaseHolderNodeId) !== ownerNodeId) {
    return refusal(
      OWNER_REFUSALS.OWNER_NODE_LEASE_HELD,
      `Another node is currently working this project. Orbit will not start a second agent in it.`,
      { workspaceRoot: root, nodeLabel, ownerNodeId },
    );
  }

  return Object.freeze({
    ownerKind: 'wsl',
    remote: true,
    ownerNodeId,
    nodeLabel,
    projectId: projection.projectId || null,
    registrationId: projection.registrationId || null,
    workspaceRoot: root,
    displayPath: describeNodePath(nodeLabel, projection.pathDisplay || root),
  });
}

/**
 * The mid-session sentence for a link that dropped under a running remote Session.
 *
 * Separate from the refusals above because the honest claim is different in kind. A
 * refusal says "this will not start". This says "we lost the wire" — and crucially NOT
 * "the Session ended", because Orbit has no evidence of that and the agent on the other
 * side is very probably still working. Reporting a dropped link as an ending is how an
 * operator abandons a Session that was fine.
 */
export function nodeUnreachableNotice({ nodeLabel, ownerNodeId = null, reconnecting = true } = {}) {
  return Object.freeze({
    type: NODE_UNREACHABLE_STATE,
    ownerNodeId,
    nodeLabel: nodeLabel || null,
    reconnecting: reconnecting !== false,
    message: `${nodeName(nodeLabel)} unreachable — the agent may still be running there; reconnecting`,
  });
}
