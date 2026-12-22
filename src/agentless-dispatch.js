/**
 * "Does this queue row require a coding agent at all?"
 *
 * Orbit dispatches several row classes that never spawn — and never could
 * spawn — a coding-agent CLI, and never invoke a model:
 *
 *   - the Qubic themed build (#1258)  — a deterministic server-side CSS merge
 *   - the Qubic onboarding actions    — embed-pieces / embed-app / unlock-worlds
 *   - build entries (entry_type 'build')     — Fastlane
 *   - file_write / file_delete metadata rows — deterministic file mutations
 *
 * Every one of these has a dedicated deterministic fast-path deep inside
 * src/spawn/spawn-claude-code.js. Those fast-paths carry comments asserting
 * that they "MUST run before any model/complexity/provider routing", but a
 * comment cannot hold an ordering: the pre-spawn provider credential gate
 * (#7064) landed IN FRONT of them, exempting only the release-gate runner and
 * entry_type 'build'. On a machine with no Claude credential — i.e. every
 * genuine first-run user — a themed build therefore failed in 0s with
 * "Provider authentication unavailable: ...\.credentials.json (absent)" at
 * onboarding prompt #1, before its own fast-path was ever reached.
 *
 * This module is the single answer to that question. It is consulted BEFORE
 * any runner selection, credential inspection, or harness routing, so a row
 * that uses no agent is never routed to one. Adding a new agentless dispatch
 * path means adding it HERE, not adding another clause to a gate.
 *
 * The two Qubic detectors are injected rather than imported because
 * _parseOnboardingAction lives inside the createApp closure in src/server.js;
 * both call sites already hold them. A missing detector is treated as
 * "cannot prove this row is agentless", which fails safe toward the gate.
 */

/** Queue-row metadata `type` values that dispatch deterministically. */
export const AGENTLESS_METADATA_TYPES = Object.freeze(['file_write', 'file_delete']);

function readMetadata(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

/**
 * Classify a queue row as agent-backed or agentless.
 *
 * @param {object} row                     the queue row (pre- or post-claim)
 * @param {object} deps
 * @param {(content: string) => boolean} deps.isQubicThemeBuild
 * @param {(content: string) => (string|null)} deps.parseOnboardingAction
 * @returns {{ requiresCodingAgent: boolean, executor: string, reason: string|null }}
 */
export function classifyRowDispatch(row, { isQubicThemeBuild, parseOnboardingAction } = {}) {
  const agent = (executor, reason) => ({ requiresCodingAgent: true, executor, reason });
  const agentless = (executor, reason) => ({ requiresCodingAgent: false, executor, reason });

  if (!row) return agent('agent', 'no row to classify');

  const entryType = String(row.entry_type || 'prompt').trim().toLowerCase();
  if (entryType === 'build') return agentless('fastlane-build', "entry_type 'build' routes to executeBuildEntry");
  // 'prompt' is the only entry type with an agent dispatch path in
  // src/spawn/spawn-claude-code.js. Anything else is deterministic by
  // construction; this also preserves releaseGateAcceptsQueueEntry's original
  // `entryType !== 'prompt'` refusal exactly.
  if (entryType !== 'prompt') return agentless('non-prompt-entry', `entry_type '${entryType}' has no agent dispatch path`);

  const metadataType = String(readMetadata(row).type || '').trim().toLowerCase();
  if (AGENTLESS_METADATA_TYPES.includes(metadataType)) {
    return agentless('deterministic-file-op', `metadata.type '${metadataType}' is a deterministic file mutation`);
  }

  // Both Qubic executors are keyed on row content, so they are only reachable
  // for the qubic project. `project` is absent on some pre-claim shapes; the
  // caller's slug is authoritative and is passed through as row.project.
  if (String(row.project || '').trim().toLowerCase() === 'qubic') {
    if (typeof isQubicThemeBuild === 'function' && isQubicThemeBuild(row.content)) {
      return agentless('qubic-themed-build', 'deterministic server-side theme merge (#1258): no agent, no model');
    }
    if (typeof parseOnboardingAction === 'function') {
      const action = parseOnboardingAction(row.content);
      if (action) return agentless('qubic-onboarding-action', `deterministic onboarding action '${action}': no agent, no model`);
    }
  }

  return agent('agent', 'row dispatches to a coding agent');
}

/**
 * The predicate. True when this row will spawn (or drive) a coding agent and
 * therefore legitimately needs provider credentials and harness routing.
 */
export function rowRequiresCodingAgent(row, deps) {
  return classifyRowDispatch(row, deps).requiresCodingAgent;
}
