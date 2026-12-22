// ─── Agent Sessions — capability grants ──────────────────────────────────────
// Spec v0.4 section 4 (Capability profiles) and invariant I10: "Every process
// epoch is bound to one immutable capability grant... A broader grant requires
// explicit human confirmation and a new process epoch."
//
// THE THREAT
//
// The thing this module defends against is silent authority growth: a still-
// running CLI process, a same-user config edit, an unenumerated plugin/MCP
// endpoint, or a stale confirmation dialog quietly widening what an agent can
// touch without the human ever seeing a fresh consent screen. Every export here
// either (a) computes whether the AUTHORITY the user was shown has actually
// changed, or (b) enforces that widening it always costs a fresh grant and a
// fresh process epoch — never an in-place elevation of a live process. That is
// exactly section 4.1's rule: "A running process never elevates from Project
// Access to Full Access."
//
// WHAT THE CAPABILITY REVISION DOES AND DOES NOT COVER
//
// computeCapabilityRevision() hashes only the eight authority inputs spec 4.3
// names as triggering a new grant: project identity, CLI identity + version
// range, profile kind, workspace identity id+revision, Orbit launch flags,
// sandbox/network setting, the normal-vs-clean configuration CHOICE, and
// declared external-tool authority. It deliberately does NOT and CANNOT hash the
// live contents of same-user CLI configuration, tools, plugins, connectors, or
// MCP servers — Orbit has no trustworthy, complete enumeration of that mutable
// surface to hash, and pretending otherwise would be exactly the "silently
// widened without telling anyone" failure this module exists to prevent. Spec
// P1 requires that limit be STATED, not hidden, so fullAccessDisclosureLines()
// prints it in plain language whenever normal configuration is enabled.
//
// PROJECT ACCESS IS A LABEL, NOT A DEFAULT
//
// Section 4.2 requires the displayed Project Access scope to equal the union of
// the CLI sandbox and every enabled helper/plugin/connector/MCP endpoint, with
// zero excess. Section 4.5 is emphatic that when that cannot be proved, Orbit
// omits the label and offers Full Access truthfully rather than silently
// widening authority under a narrower-sounding name. effectiveProjectAccessAuthority()
// and projectAccessOffered() encode that "prove it or say so" contract.

import { createHash, randomUUID } from 'node:crypto';

import { decryptContent, encryptContent } from './content-crypto.js';
import { ensureAgentSessionsSchema, PROFILE_KINDS } from './schema.js';

// ── Section 4.2 authority matrix ────────────────────────────────────────────
// The exact eight rows of the closed capability matrix table. Frozen so a
// caller cannot silently add a ninth "authority dimension" that was never
// proved by Phase 0.
export const PROJECT_ACCESS_AUTHORITY_DIMENSIONS = Object.freeze([
  Object.freeze({ id: 'filesystem', label: 'Filesystem' }),
  Object.freeze({ id: 'workspace_identity', label: 'Workspace identity' }),
  Object.freeze({ id: 'credentials', label: 'Credentials' }),
  Object.freeze({ id: 'processes', label: 'Processes' }),
  Object.freeze({ id: 'ipc_host_control', label: 'IPC and host control' }),
  Object.freeze({ id: 'network', label: 'Network' }),
  Object.freeze({ id: 'configuration_tools', label: 'Configuration and tools' }),
  Object.freeze({ id: 'clipboard_gui', label: 'Clipboard and GUI' }),
]);

// ── Section 4.3 grant-change dimensions ─────────────────────────────────────
// The exact list spec 4.3 gives for "requires a new grant": a changed project
// identity, CLI trust range, profile kind, workspace mapping, Orbit launch
// flags, sandbox/network setting, normal-versus-clean configuration choice, or
// declared external-tool authority. Both computeCapabilityRevision() and
// requiresFreshConfirmation() are built from this single list so the two can
// never silently drift apart.
export const CAPABILITY_CONFIRMATION_DIMENSIONS = Object.freeze([
  'project_identity',
  'cli_trust_range',
  'profile_kind',
  'workspace_mapping',
  'orbit_launch_flags',
  'sandbox_network_setting',
  'configuration_choice',
  'external_tool_authority',
]);

// Closed enum for evaluateProfileTransition()'s oldProcessResolution input.
export const PROCESS_RESOLUTION_KINDS = Object.freeze([
  'terminated',
  'reconciled_absent',
  'left_running',
  'ownership_uncertain',
]);

// ── Stable-key JSON, exactly like src/broker-control-ledger.js's stableValue ──
// Duplicated rather than imported: this module must not pull in the broker
// control ledger's schema/table surface just to borrow one pure function.
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function isoNow(now) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/**
 * Normalise a grant OR a grant-input object down to the eight section-4.3
 * dimensions, keyed by CAPABILITY_CONFIRMATION_DIMENSIONS id. Accepts either
 * shape so buildCapabilityGrant's raw input, a persisted grant record, and a
 * "what the user is about to request" object can all be compared the same way.
 */
function extractAuthorityDimensions(source = {}) {
  const workspaceIdentity = source.workspaceIdentity && typeof source.workspaceIdentity === 'object'
    ? source.workspaceIdentity
    : { id: source.workspaceIdentityId, revision: source.workspaceIdentityRevision };
  return {
    project_identity: String(source.projectId || ''),
    cli_trust_range: `${String(source.cliIdentity || '')}@${String(source.cliVersionRange || '')}`,
    profile_kind: String(source.profileKind || ''),
    workspace_mapping: `${String(workspaceIdentity?.id || '')}#${Number(workspaceIdentity?.revision ?? 0)}`,
    orbit_launch_flags: stableValue(source.orbitLaunchFlags ?? null),
    sandbox_network_setting: stableValue(source.sandboxNetworkSetting ?? null),
    configuration_choice: source.normalConfiguration === true,
    external_tool_authority: stableValue(source.externalToolAuthority ?? null),
  };
}

/**
 * Stable SHA-256 over ONLY the Orbit-controlled/detectable authority inputs
 * spec 4.3 enumerates. See the module banner for what this deliberately omits.
 *
 * `grantInput` accepts either `{ workspaceIdentity: { id, revision } }` or the
 * flat `{ workspaceIdentityId, workspaceIdentityRevision }` form.
 */
export function computeCapabilityRevision(grantInput = {}) {
  const canonical = JSON.stringify(stableValue(extractAuthorityDimensions(grantInput)));
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Build a fresh, immutable CapabilityGrant (spec 12.2). Every field the launch
 * path or the durable model needs is present; `capabilityRevision` is derived,
 * never accepted as input, so a caller cannot hand in a revision that does not
 * match the grant it is attached to.
 *
 * `orbitLaunchFlags` and `sandboxNetworkSetting` are accepted even though the
 * task's headline signature omits them: spec 4.3 names both as required
 * capability-revision inputs, so computeCapabilityRevision() cannot be correct
 * without somewhere to read them from. Both default to null (no flags / no
 * non-default sandbox setting) for a caller that does not have them yet.
 */
export function buildCapabilityGrant({
  sessionId,
  projectId,
  profileKind,
  workspaceIdentity,
  cliIdentity,
  cliVersionRange,
  enforcementMechanism,
  normalConfiguration = false,
  configurationRevision = null,
  displayedScope,
  externalToolAuthority = null,
  confirmationReceiptId,
  orbitLaunchFlags = null,
  sandboxNetworkSetting = null,
  now = new Date(),
} = {}) {
  const requiredStrings = { sessionId, projectId, cliIdentity, cliVersionRange, enforcementMechanism, confirmationReceiptId };
  for (const [name, value] of Object.entries(requiredStrings)) {
    if (!value || typeof value !== 'string') throw new Error(`capability-grant-${name}-required`);
  }
  if (!PROFILE_KINDS.includes(String(profileKind))) throw new Error('capability-grant-profile-kind-invalid');
  // `workspace-identity.js` emits `identityId` (matching the schema's
  // `workspace_identity_id` column); callers that already hold a normalised
  // grant-shaped record pass `id`. Both are accepted, as this module's own
  // contract comment above states -- the validation used to check only `id`,
  // which made the documented alternative throw. Found by the lifecycle
  // rehearsal composing the two modules for the first time.
  const workspaceIdentityId = workspaceIdentity
    && typeof workspaceIdentity === 'object'
    && (workspaceIdentity.identityId ?? workspaceIdentity.id);
  if (!workspaceIdentityId || workspaceIdentity.revision == null) {
    throw new Error('capability-grant-workspace-identity-required');
  }
  if (!displayedScope || typeof displayedScope !== 'object') {
    throw new Error('capability-grant-displayed-scope-required');
  }

  // Hash the NORMALISED identity, never the caller's raw object. Feeding
  // `{identityId}` and `{id}` straight in would produce two different capability
  // revisions for the same workspace, which would then read as a material
  // authority change and demand a spurious fresh confirmation.
  const revisionInput = {
    projectId,
    cliIdentity,
    cliVersionRange,
    profileKind,
    workspaceIdentity: { id: String(workspaceIdentityId), revision: Number(workspaceIdentity.revision) },
    orbitLaunchFlags,
    sandboxNetworkSetting,
    normalConfiguration,
    externalToolAuthority,
  };
  const timestamp = isoNow(now);

  return Object.freeze({
    grantId: randomUUID(),
    revision: 1,
    sessionId: String(sessionId),
    projectId: String(projectId),
    profileKind: String(profileKind),
    workspaceIdentity: Object.freeze({ id: String(workspaceIdentityId), revision: Number(workspaceIdentity.revision) }),
    cliIdentity: String(cliIdentity),
    cliVersionRange: String(cliVersionRange),
    enforcementMechanism: String(enforcementMechanism),
    normalConfiguration: normalConfiguration === true,
    configurationRevision: configurationRevision == null ? null : String(configurationRevision),
    displayedScope,
    externalToolAuthority: externalToolAuthority ?? null,
    orbitLaunchFlags: orbitLaunchFlags ?? null,
    sandboxNetworkSetting: sandboxNetworkSetting ?? null,
    confirmationReceiptId: String(confirmationReceiptId),
    capabilityRevision: computeCapabilityRevision(revisionInput),
    revoked: false,
    revokedGeneration: 0,
    revokedAt: null,
    createdAt: timestamp,
    confirmedAt: timestamp,
  });
}

/**
 * Does moving from `previousGrant` to `nextGrantInput` require a brand new,
 * explicitly human-confirmed grant? Spec 4.3: "A changed project identity, CLI
 * trust range, profile kind, workspace mapping, Orbit launch flags,
 * sandbox/network setting, normal-versus-clean configuration choice, or
 * declared external-tool authority requires a new grant."
 *
 * Returns the exact changed dimension names so the confirmation UI can show
 * the user what specifically changed, rather than a generic "please reconfirm".
 */
export function requiresFreshConfirmation(previousGrant, nextGrantInput = {}) {
  if (!previousGrant) {
    return { required: true, reasons: ['no_prior_grant'] };
  }
  const before = extractAuthorityDimensions(previousGrant);
  const after = extractAuthorityDimensions(nextGrantInput);
  const reasons = [];
  for (const dimension of CAPABILITY_CONFIRMATION_DIMENSIONS) {
    if (JSON.stringify(stableValue(before[dimension])) !== JSON.stringify(stableValue(after[dimension]))) {
      reasons.push(dimension);
    }
  }
  return { required: reasons.length > 0, reasons };
}

function isEpochEnded(epoch) {
  if (!epoch) return true; // no recorded epoch at all: nothing to end first
  return String(epoch.processState || epoch.process_state || '') === 'ended';
}

/**
 * Implements spec H2 / invariant I10 / section 4.1's profile-transition rules.
 *
 * `oldProcessResolution` must be one of PROCESS_RESOLUTION_KINDS:
 *   - 'terminated' / 'reconciled_absent': the prior exact owned process/tree is
 *     proved gone (by termination or by ownership reconciliation).
 *   - 'left_running': the user intentionally chose to keep the old process
 *     alive rather than end it.
 *   - 'ownership_uncertain': neither could be proved.
 *
 * NEVER allow in-place elevation of a RUNNING process: every path that does not
 * clearly resolve to "old epoch ended and process proved gone" or "user chose a
 * separate Session" falls through to `blocked` / `no-silent-elevation`.
 */
export function evaluateProfileTransition({
  currentGrant = null,
  currentEpoch = null,
  requestedProfileKind,
  oldProcessResolution = null,
} = {}) {
  const requested = String(requestedProfileKind || '');
  if (!PROFILE_KINDS.includes(requested)) {
    return { decision: 'blocked', reason: 'unknown-profile-kind' };
  }

  // No prior grant at all: there is no running process to elevate in place, so
  // this is simply the first launch of a new epoch.
  if (!currentGrant) {
    return { decision: 'new_epoch_same_session' };
  }

  if (requested === String(currentGrant.profileKind || '')) {
    return { decision: 'same_grant' };
  }

  // The user explicitly chose to keep the old process alive. Spec 4.1: the
  // broader launch then creates a separate, separately badged Session — it
  // never continues in the same Session while the old process still runs.
  if (oldProcessResolution === 'left_running') {
    return { decision: 'separate_session_required', reason: 'old-process-left-running' };
  }

  if (oldProcessResolution === 'ownership_uncertain') {
    return { decision: 'blocked', reason: 'ownership-uncertain' };
  }

  const resolutionProvesGone = oldProcessResolution === 'terminated' || oldProcessResolution === 'reconciled_absent';
  if (resolutionProvesGone && isEpochEnded(currentEpoch)) {
    return { decision: 'new_epoch_same_session' };
  }

  // Fallback covers: no resolution supplied, an unrecognised resolution value,
  // and the contradictory case where resolution claims the process is gone but
  // the epoch record itself is not yet marked ended. All of these leave open
  // the possibility that the old process is still running, so I10 requires
  // blocking rather than guessing.
  return { decision: 'blocked', reason: 'no-silent-elevation' };
}

/**
 * Spec 4.2: "The effective Project Access authority is the union of the CLI
 * sandbox and every enabled helper, plugin, connector, MCP endpoint, credential
 * broker, or external tool." Any endpoint that is unknown, dynamically
 * retargetable, or not trustworthily enumerated counts as EXCESS authority —
 * whether or not its declared authority looks narrow — because Orbit cannot
 * prove what it will actually do.
 */
export function effectiveProjectAccessAuthority({ sandboxMatrix = {}, enabledEndpoints = [] } = {}) {
  const endpoints = Array.isArray(enabledEndpoints) ? enabledEndpoints : [];
  const excess = [];
  const effective = { sandbox: sandboxMatrix, endpoints: [] };

  for (const endpoint of endpoints) {
    const id = String(endpoint?.id || endpoint?.name || 'unknown-endpoint');
    const reasons = [];
    if (endpoint?.known !== true) reasons.push('unknown');
    if (endpoint?.dynamicallyRetargetable === true) reasons.push('dynamically-retargetable');
    if (endpoint?.trustworthilyEnumerated !== true) reasons.push('not-trustworthily-enumerated');

    effective.endpoints.push({ id, authority: endpoint?.authority ?? null, excess: reasons.length > 0 });
    if (reasons.length > 0) excess.push({ id, reasons });
  }

  const admitsProjectAccessLabel = excess.length === 0;
  return {
    effective,
    excess,
    admitsProjectAccessLabel,
    reason: admitsProjectAccessLabel
      ? 'effective-authority-matches-displayed-matrix'
      : `excess-endpoint-authority:${excess.map(entry => entry.id).join(',')}`,
  };
}

/**
 * Spec 4.5 / 4.2: "If the mechanism cannot prove the displayed matrix, Orbit
 * omits Project Access and offers explicit Full Access." Full Access is always
 * the truthful fallback — this function never returns a state where neither
 * profile is offered, and it never widens Project Access silently to cover a
 * proof gap.
 */
export function projectAccessOffered({ enforcementProved = false, matrixComplete = false, configurationFrozen = false } = {}) {
  const gaps = [];
  if (enforcementProved !== true) gaps.push('enforcement-unproved');
  if (matrixComplete !== true) gaps.push('matrix-incomplete');
  if (configurationFrozen !== true) gaps.push('configuration-not-frozen');

  const projectAccess = gaps.length === 0;
  return {
    projectAccessOffered: projectAccess,
    // Full Access is offered explicitly and truthfully whenever Project Access
    // cannot be — never omitted, and never silently relabelled as the narrower
    // profile.
    fullAccessOffered: true,
    reason: projectAccess ? 'project-access-enforcement-proved' : `project-access-not-proved:${gaps.join(',')}`,
  };
}

/**
 * Insert a CapabilityGrant (spec 12.2) into agent_session_capability_grants.
 * `displayedScope` and `externalToolAuthority` are content-bearing (project
 * paths, declared tool endpoints) and are encrypted with content-crypto before
 * they touch the database; every other column is a closed enum, identifier, or
 * generation and stays in the clear so a launch gate can read it without a key.
 */
export function persistCapabilityGrant(db, grant, contentKey) {
  ensureAgentSessionsSchema(db);
  if (!grant || typeof grant !== 'object') throw new Error('capability-grant-required');

  const displayedScopeEnc = encryptContent(contentKey, grant.displayedScope ?? null);
  const externalToolAuthorityEnc = grant.externalToolAuthority == null
    ? null
    : encryptContent(contentKey, grant.externalToolAuthority);

  db.prepare(`
    INSERT INTO agent_session_capability_grants (
      grant_id, revision, session_id, project_id, profile_kind,
      workspace_identity_id, workspace_identity_rev,
      displayed_scope_enc, external_tool_authority_enc,
      cli_identity, cli_version_range, enforcement_mechanism,
      normal_configuration, configuration_revision, capability_revision,
      confirmation_receipt_id, confirmed_at,
      revoked, revoked_generation, revoked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    grant.grantId,
    grant.revision,
    grant.sessionId,
    grant.projectId,
    grant.profileKind,
    grant.workspaceIdentity?.id,
    grant.workspaceIdentity?.revision,
    displayedScopeEnc,
    externalToolAuthorityEnc,
    grant.cliIdentity,
    grant.cliVersionRange,
    grant.enforcementMechanism,
    grant.normalConfiguration ? 1 : 0,
    grant.configurationRevision ?? null,
    grant.capabilityRevision,
    grant.confirmationReceiptId,
    grant.confirmedAt,
    grant.revoked ? 1 : 0,
    grant.revokedGeneration ?? 0,
    grant.revokedAt ?? null,
    grant.createdAt,
  );

  return readCapabilityGrant(db, grant.grantId, contentKey);
}

/**
 * Read a CapabilityGrant back, decrypting its content-bearing columns. A
 * damaged/undecryptable envelope surfaces as `*Readable: false` with a null
 * value rather than throwing, matching decryptContent's "cannot read, never
 * read something approximate" contract.
 */
export function readCapabilityGrant(db, grantId, contentKey) {
  ensureAgentSessionsSchema(db);
  const row = db.prepare(`SELECT * FROM agent_session_capability_grants WHERE grant_id = ?`)
    .get(String(grantId || ''));
  if (!row) return null;

  const displayedScope = decryptContent(contentKey, row.displayed_scope_enc);
  const externalToolAuthority = row.external_tool_authority_enc
    ? decryptContent(contentKey, row.external_tool_authority_enc)
    : { ok: true, value: null };

  return Object.freeze({
    grantId: row.grant_id,
    revision: row.revision,
    sessionId: row.session_id,
    projectId: row.project_id,
    profileKind: row.profile_kind,
    workspaceIdentity: Object.freeze({ id: row.workspace_identity_id, revision: row.workspace_identity_rev }),
    displayedScope: displayedScope.ok ? displayedScope.value : null,
    displayedScopeReadable: displayedScope.ok,
    externalToolAuthority: externalToolAuthority.ok ? externalToolAuthority.value : null,
    externalToolAuthorityReadable: externalToolAuthority.ok,
    cliIdentity: row.cli_identity,
    cliVersionRange: row.cli_version_range,
    enforcementMechanism: row.enforcement_mechanism,
    normalConfiguration: row.normal_configuration === 1,
    configurationRevision: row.configuration_revision,
    capabilityRevision: row.capability_revision,
    confirmationReceiptId: row.confirmation_receipt_id,
    confirmedAt: row.confirmed_at,
    revoked: row.revoked === 1,
    revokedGeneration: row.revoked_generation,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  });
}

/**
 * Compare-and-set revocation: `UPDATE ... WHERE grant_id = ? AND revoked = 0`,
 * so a second call is a no-op that reports `false` rather than a second write.
 *
 * Spec 4.1: "Revoking a grant blocks new input immediately and then follows the
 * exact process-termination rules. Revocation does not claim to undo prior side
 * effects." This function only flips the durable `revoked` flag/generation —
 * it is the caller's job to stop admitting new input and to drive the exact
 * process-termination contract; this row is not, and must never be read as, a
 * claim that anything the process already did has been undone.
 */
export function revokeCapabilityGrant(db, grantId, { now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const id = String(grantId || '');
  const info = db.prepare(`
    UPDATE agent_session_capability_grants
       SET revoked = 1, revoked_generation = revoked_generation + 1, revoked_at = ?
     WHERE grant_id = ? AND revoked = 0
  `).run(isoNow(now), id);
  return info.changes > 0;
}

/**
 * The exact user-facing Full Access disclosure lines required by spec 4.3's
 * bullet list, plus the clipboard line from invariant I7 and the billing line
 * from section 2.2. These are the product's honesty surface: plain statements
 * of what the agent and its commands may do, no marketing language, no
 * hedging. `grant` is optional; when `grant.normalConfiguration` is true, an
 * additional line is appended per 4.3's requirement that enabling normal
 * configuration be disclosed as widening what Orbit cannot fully enumerate.
 */
export function fullAccessDisclosureLines(grant = {}) {
  const lines = [
    'This agent and its commands can read, create, modify, move, or delete any data the OS account can access.',
    'It can use network, localhost, IPC, processes, Docker, services, developer credentials, Git credentials, cloud CLIs, user tools, plugins, connectors, and MCP servers available in this environment.',
    'It can create side effects outside the selected project.',
    'It can start processes or services that may outlive the visible turn or Session.',
    'It can expose content to additional processors chosen through those tools.',
    'It can make changes Orbit cannot automatically review, reverse, or delete.',
    'Full Access may expose normal OS clipboard authority to child programs.',
    'Billing follows the official CLI/vendor billing source known from the approved launch configuration; user-enabled tools may have separate billing Orbit cannot enumerate.',
  ];
  if (grant?.normalConfiguration === true) {
    lines.push(
      'Normal CLI configuration is enabled for this grant: its processors, authority, and separate billing may change outside Orbit\'s visibility.',
    );
  }
  return Object.freeze(lines);
}
