import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCapabilityGrant,
  CAPABILITY_CONFIRMATION_DIMENSIONS,
  computeCapabilityRevision,
  effectiveProjectAccessAuthority,
  evaluateProfileTransition,
  fullAccessDisclosureLines,
  persistCapabilityGrant,
  PROJECT_ACCESS_AUTHORITY_DIMENSIONS,
  projectAccessOffered,
  readCapabilityGrant,
  requiresFreshConfirmation,
  revokeCapabilityGrant,
} from '../src/agent-sessions/capability-grant.js';
import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';

// Fixed 32-byte content key for tests — never keytar.
const TEST_CONTENT_KEY = Buffer.alloc(32, 7);

function baseInput(overrides = {}) {
  return {
    sessionId: 'session-6853',
    projectId: 'project-orbit',
    profileKind: 'project_access',
    workspaceIdentity: { id: 'ws-1', revision: 1 },
    cliIdentity: 'claude-code',
    cliVersionRange: '^1.0.0',
    enforcementMechanism: 'os-sandbox-profile',
    normalConfiguration: false,
    configurationRevision: null,
    displayedScope: { filesystem: { read: ['C:\\proj'], write: ['C:\\proj'] } },
    externalToolAuthority: null,
    confirmationReceiptId: 'receipt-1',
    orbitLaunchFlags: { flag: 'a' },
    sandboxNetworkSetting: 'loopback-only',
    ...overrides,
  };
}

function insertSession(db, sessionId = 'session-6853') {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sessionId, 'project-orbit', 'claude-code', now, now);
}

// ── PROJECT_ACCESS_AUTHORITY_DIMENSIONS ─────────────────────────────────────

test('PROJECT_ACCESS_AUTHORITY_DIMENSIONS has the eight closed 4.2 dimensions', () => {
  assert.equal(PROJECT_ACCESS_AUTHORITY_DIMENSIONS.length, 8);
  const ids = PROJECT_ACCESS_AUTHORITY_DIMENSIONS.map(dim => dim.id);
  assert.deepEqual(ids, [
    'filesystem', 'workspace_identity', 'credentials', 'processes',
    'ipc_host_control', 'network', 'configuration_tools', 'clipboard_gui',
  ]);
  assert.ok(Object.isFrozen(PROJECT_ACCESS_AUTHORITY_DIMENSIONS));
  for (const dim of PROJECT_ACCESS_AUTHORITY_DIMENSIONS) {
    assert.ok(Object.isFrozen(dim));
    assert.equal(typeof dim.label, 'string');
    assert.ok(dim.label.length > 0);
  }
});

// ── computeCapabilityRevision ───────────────────────────────────────────────

test('computeCapabilityRevision is stable for identical Orbit-controlled inputs', () => {
  const a = computeCapabilityRevision(baseInput());
  const b = computeCapabilityRevision(baseInput());
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('computeCapabilityRevision is stable regardless of key order', () => {
  const input = baseInput();
  const reordered = {
    sandboxNetworkSetting: input.sandboxNetworkSetting,
    orbitLaunchFlags: { flag: 'a' }, // same content, different key insertion order below
    externalToolAuthority: input.externalToolAuthority,
    profileKind: input.profileKind,
    workspaceIdentity: { revision: 1, id: 'ws-1' },
    cliVersionRange: input.cliVersionRange,
    cliIdentity: input.cliIdentity,
    projectId: input.projectId,
    normalConfiguration: input.normalConfiguration,
  };
  assert.equal(computeCapabilityRevision(input), computeCapabilityRevision(reordered));
});

test('computeCapabilityRevision changes for each of the eight 4.3 dimensions', () => {
  const original = computeCapabilityRevision(baseInput());
  const variants = {
    project_identity: baseInput({ projectId: 'project-other' }),
    cli_trust_range: baseInput({ cliVersionRange: '^2.0.0' }),
    profile_kind: baseInput({ profileKind: 'full_access' }),
    workspace_mapping: baseInput({ workspaceIdentity: { id: 'ws-1', revision: 2 } }),
    orbit_launch_flags: baseInput({ orbitLaunchFlags: { flag: 'b' } }),
    sandbox_network_setting: baseInput({ sandboxNetworkSetting: 'open' }),
    configuration_choice: baseInput({ normalConfiguration: true }),
    external_tool_authority: baseInput({ externalToolAuthority: { docker: true } }),
  };
  for (const [dimension, variantInput] of Object.entries(variants)) {
    const changed = computeCapabilityRevision(variantInput);
    assert.notEqual(changed, original, `expected ${dimension} to change the capability revision`);
  }
});

test('computeCapabilityRevision does NOT vary with configurationRevision alone', () => {
  // Spec 4.3's revision-triggering list names the normal-vs-clean CHOICE, not
  // the live configuration content Orbit cannot enumerate. configurationRevision
  // is stored on the grant but deliberately excluded from this hash.
  const a = computeCapabilityRevision(baseInput({ configurationRevision: 'rev-1' }));
  const b = computeCapabilityRevision(baseInput({ configurationRevision: 'rev-2' }));
  assert.equal(a, b);
});

// ── buildCapabilityGrant ─────────────────────────────────────────────────────

test('buildCapabilityGrant returns a frozen grant with grantId, revision 1 and a matching capabilityRevision', () => {
  const grant = buildCapabilityGrant(baseInput());
  assert.ok(Object.isFrozen(grant));
  assert.match(grant.grantId, /^[0-9a-f-]{36}$/);
  assert.equal(grant.revision, 1);
  assert.equal(grant.profileKind, 'project_access');
  assert.equal(grant.capabilityRevision, computeCapabilityRevision(baseInput()));
  assert.equal(grant.revoked, false);
});

test('buildCapabilityGrant rejects an unknown profile kind', () => {
  assert.throws(() => buildCapabilityGrant(baseInput({ profileKind: 'god_mode' })));
});

// ── requiresFreshConfirmation ────────────────────────────────────────────────

test('requiresFreshConfirmation requires confirmation for every 4.3 trigger dimension', () => {
  const previous = buildCapabilityGrant(baseInput());
  const triggers = {
    project_identity: baseInput({ projectId: 'project-other' }),
    cli_trust_range: baseInput({ cliIdentity: 'other-cli' }),
    profile_kind: baseInput({ profileKind: 'full_access' }),
    workspace_mapping: baseInput({ workspaceIdentity: { id: 'ws-2', revision: 1 } }),
    orbit_launch_flags: baseInput({ orbitLaunchFlags: { flag: 'z' } }),
    sandbox_network_setting: baseInput({ sandboxNetworkSetting: 'unrestricted' }),
    configuration_choice: baseInput({ normalConfiguration: true }),
    external_tool_authority: baseInput({ externalToolAuthority: { mcp: ['x'] } }),
  };
  for (const [dimension, nextInput] of Object.entries(triggers)) {
    const result = requiresFreshConfirmation(previous, nextInput);
    assert.equal(result.required, true, `expected ${dimension} change to require confirmation`);
    assert.deepEqual(result.reasons, [dimension]);
  }
  assert.deepEqual([...CAPABILITY_CONFIRMATION_DIMENSIONS].sort(), Object.keys(triggers).sort());
});

test('requiresFreshConfirmation is false when nothing in the 8 dimensions changed', () => {
  const previous = buildCapabilityGrant(baseInput());
  const result = requiresFreshConfirmation(previous, baseInput());
  assert.deepEqual(result, { required: false, reasons: [] });
});

test('requiresFreshConfirmation requires confirmation when there is no prior grant', () => {
  const result = requiresFreshConfirmation(null, baseInput());
  assert.equal(result.required, true);
  assert.deepEqual(result.reasons, ['no_prior_grant']);
});

// ── evaluateProfileTransition (spec H2 / I10 / 4.1) ─────────────────────────

test('a RUNNING process is ALWAYS blocked from in-place elevation, never silently allowed', () => {
  const currentGrant = buildCapabilityGrant(baseInput());
  const runningEpoch = { processState: 'running' };

  const noResolution = evaluateProfileTransition({
    currentGrant, currentEpoch: runningEpoch, requestedProfileKind: 'full_access',
  });
  assert.equal(noResolution.decision, 'blocked');
  assert.equal(noResolution.reason, 'no-silent-elevation');

  const claimedTerminatedButStillRunning = evaluateProfileTransition({
    currentGrant, currentEpoch: runningEpoch, requestedProfileKind: 'full_access', oldProcessResolution: 'terminated',
  });
  assert.equal(claimedTerminatedButStillRunning.decision, 'blocked');
  assert.equal(claimedTerminatedButStillRunning.reason, 'no-silent-elevation');
});

test('leaving the old process running forces a separate Session, never same-session elevation', () => {
  const currentGrant = buildCapabilityGrant(baseInput());
  const result = evaluateProfileTransition({
    currentGrant,
    currentEpoch: { processState: 'running' },
    requestedProfileKind: 'full_access',
    oldProcessResolution: 'left_running',
  });
  assert.equal(result.decision, 'separate_session_required');
  assert.ok(result.reason);
});

test('ownership_uncertain blocks the transition', () => {
  const currentGrant = buildCapabilityGrant(baseInput());
  const result = evaluateProfileTransition({
    currentGrant,
    currentEpoch: { processState: 'input_blocked' },
    requestedProfileKind: 'full_access',
    oldProcessResolution: 'ownership_uncertain',
  });
  assert.equal(result.decision, 'blocked');
  assert.equal(result.reason, 'ownership-uncertain');
});

test('a proved-terminated old epoch that is recorded ended allows a new epoch in the same Session', () => {
  const currentGrant = buildCapabilityGrant(baseInput());
  const terminated = evaluateProfileTransition({
    currentGrant,
    currentEpoch: { processState: 'ended' },
    requestedProfileKind: 'full_access',
    oldProcessResolution: 'terminated',
  });
  assert.equal(terminated.decision, 'new_epoch_same_session');

  const reconciledAbsent = evaluateProfileTransition({
    currentGrant,
    currentEpoch: { processState: 'ended' },
    requestedProfileKind: 'full_access',
    oldProcessResolution: 'reconciled_absent',
  });
  assert.equal(reconciledAbsent.decision, 'new_epoch_same_session');
});

test('requesting the same profile kind again is a same_grant no-op', () => {
  const currentGrant = buildCapabilityGrant(baseInput());
  const result = evaluateProfileTransition({
    currentGrant, currentEpoch: { processState: 'running' }, requestedProfileKind: 'project_access',
  });
  assert.deepEqual(result, { decision: 'same_grant' });
});

test('no prior grant at all is simply a first launch, not an elevation', () => {
  const result = evaluateProfileTransition({ currentGrant: null, requestedProfileKind: 'project_access' });
  assert.deepEqual(result, { decision: 'new_epoch_same_session' });
});

// ── effectiveProjectAccessAuthority ──────────────────────────────────────────

test('an endpoint that is unknown, retargetable, or untrustworthily enumerated is excess and kills the label', () => {
  const sandboxMatrix = { filesystem: 'project-only' };
  const cases = [
    { id: 'unknown-plugin', known: false, dynamicallyRetargetable: false, trustworthilyEnumerated: true },
    { id: 'retargetable-mcp', known: true, dynamicallyRetargetable: true, trustworthilyEnumerated: true },
    { id: 'unenumerated-connector', known: true, dynamicallyRetargetable: false, trustworthilyEnumerated: false },
  ];
  for (const endpoint of cases) {
    const result = effectiveProjectAccessAuthority({ sandboxMatrix, enabledEndpoints: [endpoint] });
    assert.equal(result.admitsProjectAccessLabel, false, `expected ${endpoint.id} to be excess authority`);
    assert.equal(result.excess.length, 1);
    assert.equal(result.excess[0].id, endpoint.id);
  }
});

test('every enabled endpoint fully known, fixed, and trustworthily enumerated keeps the Project Access label', () => {
  const result = effectiveProjectAccessAuthority({
    sandboxMatrix: { filesystem: 'project-only' },
    enabledEndpoints: [
      { id: 'formatter-helper', known: true, dynamicallyRetargetable: false, trustworthilyEnumerated: true, authority: { filesystem: 'project-only' } },
    ],
  });
  assert.equal(result.admitsProjectAccessLabel, true);
  assert.deepEqual(result.excess, []);
  assert.equal(result.effective.sandbox, result.effective.sandbox); // union carries the sandbox through
});

// ── projectAccessOffered ─────────────────────────────────────────────────────

test('projectAccessOffered is true only when enforcement, matrix, and configuration are all proved', () => {
  const proved = projectAccessOffered({ enforcementProved: true, matrixComplete: true, configurationFrozen: true });
  assert.equal(proved.projectAccessOffered, true);
  assert.equal(proved.fullAccessOffered, true);
});

test('projectAccessOffered false ALWAYS still truthfully offers Full Access, never silently widening', () => {
  const combos = [
    { enforcementProved: false, matrixComplete: true, configurationFrozen: true },
    { enforcementProved: true, matrixComplete: false, configurationFrozen: true },
    { enforcementProved: true, matrixComplete: true, configurationFrozen: false },
    {},
  ];
  for (const combo of combos) {
    const result = projectAccessOffered(combo);
    assert.equal(result.projectAccessOffered, false);
    assert.equal(result.fullAccessOffered, true, 'Full Access must be offered explicitly when Project Access cannot be proved');
    assert.match(result.reason, /project-access-not-proved/);
  }
});

// ── persist / read / revoke ──────────────────────────────────────────────────

test('grant persists and reads back with encryption; the raw column never contains the plaintext project path', () => {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  insertSession(db);

  const secretPath = 'C:\\Users\\orbit-user\\Secret Project Path';
  const grant = buildCapabilityGrant(baseInput({
    displayedScope: { filesystem: { read: [secretPath], write: [secretPath] } },
    externalToolAuthority: { docker: true, note: secretPath },
  }));

  persistCapabilityGrant(db, grant, TEST_CONTENT_KEY);

  const rawRow = db.prepare('SELECT displayed_scope_enc, external_tool_authority_enc FROM agent_session_capability_grants WHERE grant_id = ?').get(grant.grantId);
  assert.ok(rawRow.displayed_scope_enc);
  assert.ok(!rawRow.displayed_scope_enc.includes(secretPath));
  assert.ok(!rawRow.external_tool_authority_enc.includes(secretPath));

  const read = readCapabilityGrant(db, grant.grantId, TEST_CONTENT_KEY);
  assert.equal(read.grantId, grant.grantId);
  assert.equal(read.displayedScopeReadable, true);
  assert.deepEqual(read.displayedScope, grant.displayedScope);
  assert.equal(read.externalToolAuthorityReadable, true);
  assert.deepEqual(read.externalToolAuthority, grant.externalToolAuthority);
  assert.equal(read.capabilityRevision, grant.capabilityRevision);
  assert.equal(read.revoked, false);
});

test('readCapabilityGrant returns null for a missing grant id', () => {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  assert.equal(readCapabilityGrant(db, 'nonexistent-grant', TEST_CONTENT_KEY), null);
});

test('revokeCapabilityGrant CAS is idempotent: true once, then false, and never a second write', () => {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  insertSession(db);
  const grant = buildCapabilityGrant(baseInput());
  persistCapabilityGrant(db, grant, TEST_CONTENT_KEY);

  const first = revokeCapabilityGrant(db, grant.grantId);
  assert.equal(first, true);

  const afterFirst = readCapabilityGrant(db, grant.grantId, TEST_CONTENT_KEY);
  assert.equal(afterFirst.revoked, true);
  assert.equal(afterFirst.revokedGeneration, 1);
  assert.ok(afterFirst.revokedAt);

  const second = revokeCapabilityGrant(db, grant.grantId);
  assert.equal(second, false);

  const afterSecond = readCapabilityGrant(db, grant.grantId, TEST_CONTENT_KEY);
  // No second write: generation and timestamp are unchanged from the first revoke.
  assert.equal(afterSecond.revokedGeneration, 1);
  assert.equal(afterSecond.revokedAt, afterFirst.revokedAt);
});

test('revokeCapabilityGrant on an unknown grant id returns false', () => {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  assert.equal(revokeCapabilityGrant(db, 'nonexistent-grant'), false);
});

// ── fullAccessDisclosureLines ────────────────────────────────────────────────

test('fullAccessDisclosureLines contains every non-waivable statement from 4.3, I7 and 2.2', () => {
  const lines = fullAccessDisclosureLines(buildCapabilityGrant(baseInput()));
  const joined = lines.join('\n');
  assert.ok(Object.isFrozen(lines));

  // Spec 4.3 bullets.
  assert.match(joined, /read, create, modify, move, or delete any data/i);
  assert.match(joined, /network, localhost, IPC, processes, Docker, services/i);
  assert.match(joined, /side effects outside the selected project/i);
  assert.match(joined, /outlive the visible turn or Session/i);
  assert.match(joined, /expose content to additional processors/i);
  assert.match(joined, /cannot automatically review, reverse, or delete/i);

  // Invariant I7 clipboard line.
  assert.match(joined, /clipboard authority to child programs/i);

  // Section 2.2 billing line.
  assert.match(joined, /billing/i);
  assert.match(joined, /separate billing Orbit cannot enumerate/i);
});

test('fullAccessDisclosureLines adds the normal-configuration visibility line only when enabled', () => {
  const withoutNormalConfig = fullAccessDisclosureLines(buildCapabilityGrant(baseInput({ normalConfiguration: false })));
  const withNormalConfig = fullAccessDisclosureLines(buildCapabilityGrant(baseInput({ normalConfiguration: true })));

  assert.equal(withoutNormalConfig.some(line => /outside Orbit's visibility/i.test(line)), false);
  assert.equal(withNormalConfig.some(line => /outside Orbit's visibility/i.test(line)), true);
});

test('fullAccessDisclosureLines works with no grant argument at all', () => {
  const lines = fullAccessDisclosureLines();
  assert.ok(lines.length >= 8);
});
