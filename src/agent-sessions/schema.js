// ============================================================
// Orbit — Agent Sessions durable schema
// ============================================================
// The durable model from spec v0.4 section 12. Every table here exists because
// some authority must survive a crash: an input fence that must outlive the
// Supervisor that wrote it, a launch reservation that must exist before a child
// process does, a transfer claim that must be reconcilable against the Pipeline.
//
// WHY A SEPARATE DATABASE FILE
//
// Session content lives in ~/.orbit/agent-sessions.db, not in queue.db. Three
// reasons, all from the spec:
//
//   * Section 10.1 requires a bounded, auditable inventory of every place
//     Session content can land — including WAL, SHM and journal files. A
//     dedicated database makes that inventory a directory listing instead of a
//     column-by-column argument about a 60-table shared schema.
//   * Section 10.3 requires transcript deletion to remove Orbit-owned Session
//     material without touching Pipeline-owned rows. Separate files make that
//     boundary physical.
//   * Section 11 REQUIRES the two stores to be unable to share one transaction —
//     that is precisely why the candidate transfer needs a single-use origin key
//     and startup reconciliation rather than a naive atomic insert. Putting the
//     candidate next to the queue row would hide the real failure mode instead of
//     forcing us to handle it.
//
// WHAT IS AND IS NOT ENCRYPTED
//
// Columns suffixed `_enc` hold AES-256-GCM envelopes from ./content-crypto.js.
// Everything else is deliberately content-free: random identifiers, closed enum
// strings, integer generations, ISO timestamps, and fingerprints that are
// SHA-256 over identity tuples only — never over payload. Section 12.8 is
// explicit that a streaming frame must leave no durable id, class, count,
// sequence, outcome, payload, length, digest or timing behind, so there is no
// table here for streaming frames at all. That absence is the control.

import { createRequire } from 'node:module';
import { getDatabase } from '../db-driver.js';

const require = createRequire(import.meta.url);
const SCHEMA_READY = new WeakSet();

/**
 * Open the Agent Sessions store.
 *
 * Mirrors openBrokerControlDatabase's dual-runtime fallback: tests and CLI tooling
 * run under a plain Node whose ABI differs from Electron's, and the built-in
 * synchronous driver preserves the same narrow interface without rebuilding the
 * native dependency tree.
 */
export function openAgentSessionsDatabase(path) {
  try {
    return getDatabase(path);
  } catch (error) {
    const abiMismatch = error?.code === 'ERR_DLOPEN_FAILED'
      || /NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(String(error?.message || ''));
    if (!abiMismatch) throw error;
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(path);
  }
}

// ── Closed enums ─────────────────────────────────────────────
// Every state column carries a CHECK constraint built from these, so an unknown
// state fails at the storage layer rather than becoming a silent third meaning.

export const PROFILE_KINDS = Object.freeze(['project_access', 'full_access']);

export const PROCESS_STATES = Object.freeze([
  'not_started', 'starting', 'running', 'ending', 'ended',
  'auth_blocked', 'input_blocked', 'ownership_uncertain', 'error',
]);

export const LAUNCH_STATES = Object.freeze([
  'reserved', 'supervisor_ready', 'child_identity_bound', 'pty_bound',
  'input_enabled', 'ended', 'ownership_uncertain',
]);

export const FENCE_STATES = Object.freeze(['open', 'capture_stopped', 'input_blocked', 'ended']);

export const COMPOSER_RECEIPT_STATES = Object.freeze([
  'accepted', 'write_claimed', 'written', 'revoked_before_write', 'partial_or_unknown',
]);

export const SAVE_AS_STATES = Object.freeze([
  'destination_selected', 'unsupported_destination', 'planned', 'partial_created',
  'flushed', 'published', 'ambiguous', 'removed', 'error',
]);

export const CANDIDATE_STATES = Object.freeze([
  'draft', 'approved', 'transferring', 'pipeline_owned', 'transfer_error', 'deleted',
]);

export const APPROVAL_NONCE_STATES = Object.freeze(['active', 'consumed', 'invalidated']);

export const TRANSCRIPT_STATES = Object.freeze(['recording', 'capture_stopped', 'unrecorded', 'deleted']);

export const CAPTURE_STOP_REASONS = Object.freeze([
  'private_input_signal', 'manual_stop_recording', 'auth_blocked', 'unrecorded_session',
]);

// gap #3: vendor-own-conversation resume mapping. 'not_captured' is the honest
// starting value — a launch that never finds a vendor conversation file stays
// here rather than being guessed into something else. 'resume_unsupported' is
// distinct from 'capture_failed': the former means this agent has no known
// resume mechanism at all (see session-manager.js's vendorResumeSupportFor), the
// latter means resume IS supported but this particular capture attempt found
// nothing in time.
export const VENDOR_CONVERSATION_CAPTURE_STATES = Object.freeze([
  'not_captured', 'captured', 'capture_failed', 'resume_used', 'resume_unsupported',
]);

function checkIn(column, values) {
  return `CHECK (${column} IN (${values.map(value => `'${value}'`).join(', ')}))`;
}

// ── Schema ───────────────────────────────────────────────────

export function ensureAgentSessionsSchema(db) {
  if (SCHEMA_READY.has(db)) return db;
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  } catch { /* existing runtime policy remains authoritative */ }

  db.exec(`
    -- 12.1 AgentSession ------------------------------------------------------
    CREATE TABLE IF NOT EXISTS agent_sessions (
      session_id            TEXT PRIMARY KEY,
      project_id            TEXT NOT NULL,
      display_path_enc      TEXT,
      title_enc             TEXT,
      agent_id              TEXT NOT NULL,
      cli_identity          TEXT,
      cli_version           TEXT,
      current_epoch_id      TEXT,
      transcript_state      TEXT NOT NULL DEFAULT 'unrecorded' ${checkIn('transcript_state', TRANSCRIPT_STATES)},
      retention_deadline_at TEXT,
      search_revision       INTEGER NOT NULL DEFAULT 0,
      process_state         TEXT NOT NULL DEFAULT 'not_started' ${checkIn('process_state', PROCESS_STATES)},
      last_error_code       TEXT,
      -- Sidebar organization is metadata, not transcript content. It stays with
      -- the Session so pinning, grouping, ordering and archiving survive a restart
      -- without putting a second plaintext copy in the renderer.
      sidebar_starred       INTEGER NOT NULL DEFAULT 0 CHECK (sidebar_starred IN (0, 1)),
      sidebar_group         TEXT,
      sidebar_order         REAL,
      sidebar_archived      INTEGER NOT NULL DEFAULT 0 CHECK (sidebar_archived IN (0, 1)),
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_project ON agent_sessions(project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_retention ON agent_sessions(retention_deadline_at)
      WHERE retention_deadline_at IS NOT NULL;

    -- A controller's durable index of Sessions owned by another node.  It holds
    -- provenance only (never transcript content) so the Apollo sidebar can restore
    -- a remote row after this process restarts and then reconcile it with its owner.
    CREATE TABLE IF NOT EXISTS agent_session_remote_bindings (
      session_id       TEXT PRIMARY KEY,
      owner_node_id    TEXT NOT NULL,
      node_label       TEXT NOT NULL,
      project_id       TEXT,
      workspace_root   TEXT,
      display_path     TEXT,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_remote_bindings_owner
      ON agent_session_remote_bindings(owner_node_id, updated_at);

    -- 12.3 WorkspaceIdentity -------------------------------------------------
    CREATE TABLE IF NOT EXISTS agent_session_workspace_identities (
      identity_id               TEXT PRIMARY KEY,
      revision                  INTEGER NOT NULL DEFAULT 1,
      session_id                TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      project_mapping_revision  TEXT,
      canonical_root_enc        TEXT NOT NULL,
      real_root_enc             TEXT,
      traverses_link            INTEGER NOT NULL DEFAULT 0 CHECK (traverses_link IN (0, 1)),
      volume_id                 TEXT NOT NULL,
      root_object_id            TEXT NOT NULL,
      revalidation_generation   INTEGER NOT NULL DEFAULT 0,
      last_revalidation_result  TEXT,
      created_at                TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_ws_identity_session
      ON agent_session_workspace_identities(session_id, revision);

    -- 12.2 CapabilityGrant ---------------------------------------------------
    -- The displayed scope is stored as an encrypted JSON document because it
    -- contains project paths and declared tool endpoints. The profile kind and
    -- revision stay in the clear so a launch gate can read them without a key.
    CREATE TABLE IF NOT EXISTS agent_session_capability_grants (
      grant_id                  TEXT PRIMARY KEY,
      revision                  INTEGER NOT NULL DEFAULT 1,
      session_id                TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      project_id                TEXT NOT NULL,
      profile_kind              TEXT NOT NULL ${checkIn('profile_kind', PROFILE_KINDS)},
      workspace_identity_id     TEXT NOT NULL,
      workspace_identity_rev    INTEGER NOT NULL,
      displayed_scope_enc       TEXT NOT NULL,
      external_tool_authority_enc TEXT,
      cli_identity              TEXT NOT NULL,
      cli_version_range         TEXT NOT NULL,
      enforcement_mechanism     TEXT NOT NULL,
      normal_configuration      INTEGER NOT NULL DEFAULT 0 CHECK (normal_configuration IN (0, 1)),
      configuration_revision    TEXT,
      capability_revision       TEXT NOT NULL,
      confirmation_receipt_id   TEXT NOT NULL,
      confirmed_at              TEXT NOT NULL,
      revoked                   INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
      revoked_generation        INTEGER NOT NULL DEFAULT 0,
      revoked_at                TEXT,
      created_at                TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_grant_session
      ON agent_session_capability_grants(session_id, revision);

    -- 12.5 ProcessEpoch ------------------------------------------------------
    CREATE TABLE IF NOT EXISTS agent_session_epochs (
      epoch_id                  TEXT PRIMARY KEY,
      session_id                TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      grant_id                  TEXT NOT NULL,
      grant_revision            INTEGER NOT NULL,
      executable_identity       TEXT,
      launch_chain_identity     TEXT,
      pid                       INTEGER,
      process_start_identity    TEXT,
      pty_identity              TEXT,
      process_state             TEXT NOT NULL DEFAULT 'not_started' ${checkIn('process_state', PROCESS_STATES)},
      input_lease_id            TEXT,
      authority_generation      INTEGER NOT NULL DEFAULT 0,
      interaction_generation    INTEGER NOT NULL DEFAULT 0,
      auth_generation           INTEGER NOT NULL DEFAULT 0,
      capture_generation        INTEGER NOT NULL DEFAULT 0,
      terminal_profile_revision TEXT,
      started_at                TEXT,
      ended_at                  TEXT,
      start_reason              TEXT,
      end_reason                TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_epoch_session ON agent_session_epochs(session_id, started_at);

    -- 12.4 LaunchOperation ---------------------------------------------------
    -- Reserved BEFORE any child exists, so startup reconciliation can always tell
    -- "never spawned" from "possibly spawned" (spec H6).
    CREATE TABLE IF NOT EXISTS agent_session_launch_operations (
      launch_id                 TEXT PRIMARY KEY,
      launch_token              TEXT NOT NULL,
      session_id                TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      epoch_id                  TEXT NOT NULL,
      grant_id                  TEXT NOT NULL,
      grant_revision            INTEGER NOT NULL,
      workspace_identity_id     TEXT NOT NULL,
      workspace_identity_rev    INTEGER NOT NULL,
      state                     TEXT NOT NULL ${checkIn('state', LAUNCH_STATES)},
      state_revision            INTEGER NOT NULL DEFAULT 0,
      supervisor_instance_id    TEXT,
      supervisor_pid            INTEGER,
      executable_path_enc       TEXT,
      child_pid                 INTEGER,
      child_start_identity      TEXT,
      job_group_identity        TEXT,
      pty_identity              TEXT,
      reconciliation_result     TEXT,
      reconciled_at             TEXT,
      requested_model           TEXT,
      created_at                TEXT NOT NULL,
      updated_at                TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_launch_session ON agent_session_launch_operations(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_launch_unresolved ON agent_session_launch_operations(state)
      WHERE state NOT IN ('ended', 'ownership_uncertain');

    -- 12.8 InputEpochFence ---------------------------------------------------
    -- One row per process epoch. Only FENCE TRANSITIONS are persisted; streaming
    -- frames deliberately have no representation anywhere in this database.
    CREATE TABLE IF NOT EXISTS agent_session_input_fences (
      epoch_id                    TEXT PRIMARY KEY,
      session_id                  TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      supervisor_instance_id      TEXT NOT NULL,
      process_ownership_generation INTEGER NOT NULL DEFAULT 0,
      pty_ownership_generation    INTEGER NOT NULL DEFAULT 0,
      input_authority_generation  INTEGER NOT NULL DEFAULT 0,
      capture_generation          INTEGER NOT NULL DEFAULT 0,
      state                       TEXT NOT NULL DEFAULT 'open' ${checkIn('state', FENCE_STATES)},
      capture_stopped_generation  INTEGER,
      capture_stopped_reason      TEXT ${checkIn('COALESCE(capture_stopped_reason, \'private_input_signal\')', CAPTURE_STOP_REASONS)},
      capture_stopped_at          TEXT,
      blocked_reason              TEXT,
      created_at                  TEXT NOT NULL,
      updated_at                  TEXT NOT NULL
    );

    -- Exactly one capture-stop marker per epoch, enforced by storage rather than
    -- by the caller remembering to be idempotent (spec I9).
    CREATE TRIGGER IF NOT EXISTS agent_fence_capture_stop_is_once
      BEFORE UPDATE OF capture_stopped_generation ON agent_session_input_fences
      WHEN OLD.capture_stopped_generation IS NOT NULL
       AND NEW.capture_stopped_generation IS NOT NULL
       AND NEW.capture_stopped_generation <> OLD.capture_stopped_generation
      BEGIN SELECT RAISE(ABORT, 'agent-session capture stop is irreversible and single-valued'); END;

    -- Capture stop never un-stops. Recording cannot resume within an epoch.
    CREATE TRIGGER IF NOT EXISTS agent_fence_capture_stop_never_clears
      BEFORE UPDATE ON agent_session_input_fences
      WHEN OLD.capture_stopped_generation IS NOT NULL AND NEW.capture_stopped_generation IS NULL
      BEGIN SELECT RAISE(ABORT, 'agent-session capture stop cannot be cleared'); END;

    -- 12.8 ComposerReceipt ---------------------------------------------------
    -- The ONLY per-frame durable row in the system, and only because composer
    -- content is already admitted to the encrypted canonical event stream.
    CREATE TABLE IF NOT EXISTS agent_session_composer_receipts (
      frame_id                  TEXT PRIMARY KEY,
      session_id                TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      epoch_id                  TEXT NOT NULL,
      internal_sequence         INTEGER NOT NULL,
      lease_id                  TEXT NOT NULL,
      authority_generation      INTEGER NOT NULL,
      interaction_generation    INTEGER NOT NULL,
      capture_generation        INTEGER NOT NULL,
      state                     TEXT NOT NULL ${checkIn('state', COMPOSER_RECEIPT_STATES)},
      idempotency_material_enc  TEXT,
      created_at                TEXT NOT NULL,
      settled_at                TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_composer_unresolved
      ON agent_session_composer_receipts(epoch_id, state)
      WHERE state IN ('accepted', 'write_claimed');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_composer_epoch_sequence
      ON agent_session_composer_receipts(epoch_id, internal_sequence);

    -- 12.6 SessionEvent ------------------------------------------------------
    -- Append-only canonical stream. Enforced at the storage layer, following the
    -- job_lifecycle_events precedent.
    CREATE TABLE IF NOT EXISTS agent_session_events (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id        TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      sequence          INTEGER NOT NULL,
      epoch_id          TEXT NOT NULL,
      capture_generation INTEGER NOT NULL DEFAULT 0,
      event_kind        TEXT NOT NULL,
      provenance        TEXT NOT NULL CHECK (provenance IN ('orbit_trusted', 'untrusted_terminal', 'user_composer')),
      payload_enc       TEXT,
      renderer_version  TEXT,
      occurred_at       TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_events_sequence
      ON agent_session_events(session_id, sequence);
    CREATE TRIGGER IF NOT EXISTS agent_events_no_update
      BEFORE UPDATE ON agent_session_events
      BEGIN SELECT RAISE(ABORT, 'agent_session_events is append-only'); END;

    -- 12.7 TerminalSnapshot --------------------------------------------------
    CREATE TABLE IF NOT EXISTS agent_session_snapshots (
      snapshot_id             TEXT PRIMARY KEY,
      session_id              TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      epoch_id                TEXT NOT NULL,
      terminal_schema_revision TEXT NOT NULL,
      source_sequence         INTEGER NOT NULL,
      capture_generation      INTEGER NOT NULL,
      emulator_state_enc      TEXT NOT NULL,
      invalidated             INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1)),
      invalidated_reason      TEXT,
      created_at              TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_snapshot_session
      ON agent_session_snapshots(session_id, source_sequence);

    -- 12.9 SaveAsOperation ---------------------------------------------------
    CREATE TABLE IF NOT EXISTS agent_session_saveas_operations (
      operation_id            TEXT PRIMARY KEY,
      session_id              TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      source_revision         INTEGER NOT NULL,
      selected_ranges_enc     TEXT,
      format                  TEXT NOT NULL CHECK (format IN ('rendered_text_utf8', 'canonical_events_jsonl')),
      destination_parent_id   TEXT,
      final_name_enc          TEXT,
      primitive_profile       TEXT,
      expected_digest         TEXT,
      partial_identity        TEXT,
      state                   TEXT NOT NULL ${checkIn('state', SAVE_AS_STATES)},
      user_owned              INTEGER NOT NULL DEFAULT 0 CHECK (user_owned IN (0, 1)),
      error_code              TEXT,
      created_at              TEXT NOT NULL,
      updated_at              TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_saveas_unresolved
      ON agent_session_saveas_operations(state)
      WHERE state NOT IN ('published', 'removed', 'unsupported_destination');

    -- 12.10 SessionPipelineCandidate ----------------------------------------
    CREATE TABLE IF NOT EXISTS agent_session_pipeline_candidates (
      candidate_id            TEXT PRIMARY KEY,
      session_id              TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      artifact_type           TEXT NOT NULL CHECK (artifact_type IN ('prompt_only', 'selected_transcript')),
      revision                INTEGER NOT NULL DEFAULT 1,
      content_enc             TEXT NOT NULL,
      destination_binding_enc TEXT,
      source_ranges_enc       TEXT,
      preview_state           TEXT,
      approval_subject_digest_enc TEXT,
      state                   TEXT NOT NULL DEFAULT 'draft' ${checkIn('state', CANDIDATE_STATES)},
      expires_at              TEXT,
      pipeline_row_id         INTEGER,
      pipeline_proof_enc      TEXT,
      created_at              TEXT NOT NULL,
      updated_at              TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_candidate_session
      ON agent_session_pipeline_candidates(session_id, state);

    -- 12.11 Approval nonce + transfer claim ----------------------------------
    -- The nonce is single-use. The origin key is UNIQUE, which is what makes
    -- "one receipt creates at most one Pipeline row" a storage guarantee rather
    -- than a code convention.
    CREATE TABLE IF NOT EXISTS agent_session_candidate_transfers (
      approval_nonce          TEXT PRIMARY KEY,
      candidate_id            TEXT NOT NULL REFERENCES agent_session_pipeline_candidates(candidate_id) ON DELETE CASCADE,
      candidate_revision      INTEGER NOT NULL,
      session_id              TEXT NOT NULL,
      origin_key              TEXT NOT NULL,
      destination_project     TEXT NOT NULL,
      destination_config_rev  TEXT NOT NULL,
      execution_mode          TEXT NOT NULL,
      base_selection_policy   TEXT NOT NULL CHECK (base_selection_policy IN ('exact_commit', 'dispatch_time_policy')),
      base_commit             TEXT,
      configured_ref          TEXT,
      nonce_state             TEXT NOT NULL DEFAULT 'active' ${checkIn('nonce_state', APPROVAL_NONCE_STATES)},
      claim_state             TEXT NOT NULL DEFAULT 'unclaimed'
                                CHECK (claim_state IN ('unclaimed', 'claimed', 'settled', 'error')),
      destination_lookup      TEXT,
      pipeline_row_id         INTEGER,
      approved_at             TEXT NOT NULL,
      consumed_at             TEXT,
      settled_at              TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_transfer_origin_key
      ON agent_session_candidate_transfers(origin_key);
    CREATE INDEX IF NOT EXISTS idx_agent_transfer_unsettled
      ON agent_session_candidate_transfers(claim_state)
      WHERE claim_state IN ('claimed', 'error');

    -- Sidebar section state is presentation-only, but unlike a browser preference it
    -- must survive a renderer restart and follow the same durable store as #7078's
    -- row organization. The key is a project identifier, never a conversation title.
    CREATE TABLE IF NOT EXISTS agent_session_sidebar_sections (
      section_key            TEXT PRIMARY KEY,
      collapsed              INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
      updated_at             TEXT NOT NULL
    );

    -- A consumed nonce never returns to active. Section 11.2: proved absence
    -- invalidates it and the candidate returns to draft for a FRESH approval.
    CREATE TRIGGER IF NOT EXISTS agent_transfer_nonce_never_reactivates
      BEFORE UPDATE OF nonce_state ON agent_session_candidate_transfers
      WHEN OLD.nonce_state IN ('consumed', 'invalidated') AND NEW.nonce_state = 'active'
      BEGIN SELECT RAISE(ABORT, 'a consumed approval nonce can never be reactivated'); END;

    -- Vendor conversation mapping (additive; gap #3 of the 2026-08-31 audit pass).
    --
    -- WHY THIS EXISTS. RAW_UNRECORDED_ONLY (recorded-outcomes.js) means Orbit's own
    -- transcript is not the recovery path for a restart today, and changing that is
    -- a product-owner decision this module does not make. But the vendor CLI keeps
    -- its OWN conversation state under CLAUDE_CONFIG_DIR independent of anything
    -- Orbit records, and Claude Code accepts a --resume <id> flag to continue it.
    -- This table is the durable mapping from one Orbit Session to the vendor's own
    -- conversation identifier, captured best-effort after a launch. It is NOT a
    -- second transcript store — no conversation content is ever read or copied
    -- here, only the id the vendor already assigned, and that id is still treated
    -- as content-shaped (a Session with only one active conversation makes the id
    -- an effective session fingerprint) and stored encrypted like everything else
    -- in this file.
    --
    -- ONE ROW PER SESSION, not per epoch: a resumed launch opens a NEW epoch but
    -- should, if the vendor CLI behaves as documented, keep writing to the SAME
    -- vendor conversation id, so overwriting on capture is correct — last_epoch_id
    -- records which epoch most recently confirmed it, for diagnosis when it does
    -- not match.
    CREATE TABLE IF NOT EXISTS agent_session_vendor_conversations (
      session_id                 TEXT PRIMARY KEY REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
      agent_id                   TEXT NOT NULL,
      vendor_conversation_id_enc TEXT,
      capture_state              TEXT NOT NULL DEFAULT 'not_captured'
                                    ${checkIn('capture_state', VENDOR_CONVERSATION_CAPTURE_STATES)},
      capture_mechanism          TEXT,
      capture_reason             TEXT,
      last_epoch_id              TEXT,
      captured_at                TEXT,
      updated_at                 TEXT NOT NULL
    );
  `);

  // Add the content-free sidebar metadata to installations whose database predates
  // the unified row-actions menu. These columns deliberately live on the Session,
  // not in browser storage: a reload must not lose an arrangement a user made.
  const agentSessionColumns = db.prepare('PRAGMA table_info(agent_sessions)').all().map(column => column.name);
  const sidebarMigrations = [
    ['sidebar_starred', 'ALTER TABLE agent_sessions ADD COLUMN sidebar_starred INTEGER NOT NULL DEFAULT 0 CHECK (sidebar_starred IN (0, 1))'],
    ['sidebar_group', 'ALTER TABLE agent_sessions ADD COLUMN sidebar_group TEXT'],
    ['sidebar_order', 'ALTER TABLE agent_sessions ADD COLUMN sidebar_order REAL'],
    ['sidebar_archived', 'ALTER TABLE agent_sessions ADD COLUMN sidebar_archived INTEGER NOT NULL DEFAULT 0 CHECK (sidebar_archived IN (0, 1))'],
    // #7927b — the commit and branch a Session launched on. Repository metadata, not
    // content; the Sessions workspace's read-only Changes pane is pinned to them.
    ['base_commit', 'ALTER TABLE agent_sessions ADD COLUMN base_commit TEXT'],
    ['base_branch', 'ALTER TABLE agent_sessions ADD COLUMN base_branch TEXT'],
  ];
  for (const [column, sql] of sidebarMigrations) {
    if (!agentSessionColumns.includes(column)) db.exec(sql);
  }
  const launchOperationColumns = db.prepare('PRAGMA table_info(agent_session_launch_operations)').all().map(column => column.name);
  if (!launchOperationColumns.includes('requested_model')) {
    db.exec('ALTER TABLE agent_session_launch_operations ADD COLUMN requested_model TEXT');
  }

  SCHEMA_READY.add(db);
  return db;
}

/**
 * Every table this subsystem owns. Used by the section 10.1 storage inventory and
 * by transcript deletion, so neither can silently miss one.
 */
export const AGENT_SESSION_TABLES = Object.freeze([
  'agent_sessions',
  'agent_session_workspace_identities',
  'agent_session_capability_grants',
  'agent_session_epochs',
  'agent_session_launch_operations',
  'agent_session_input_fences',
  'agent_session_composer_receipts',
  'agent_session_events',
  'agent_session_snapshots',
  'agent_session_saveas_operations',
  'agent_session_pipeline_candidates',
  'agent_session_candidate_transfers',
  'agent_session_sidebar_sections',
  'agent_session_vendor_conversations',
]);

/**
 * Columns holding ciphertext. The privacy audit asserts that every column NOT in
 * this list is content-free, so the list is part of the contract, not a comment.
 */
export const ENCRYPTED_COLUMNS = Object.freeze({
  agent_sessions: ['display_path_enc', 'title_enc'],
  agent_session_workspace_identities: ['canonical_root_enc', 'real_root_enc'],
  agent_session_capability_grants: ['displayed_scope_enc', 'external_tool_authority_enc'],
  agent_session_epochs: [],
  agent_session_launch_operations: ['executable_path_enc'],
  agent_session_input_fences: [],
  agent_session_composer_receipts: ['idempotency_material_enc'],
  agent_session_events: ['payload_enc'],
  agent_session_snapshots: ['emulator_state_enc'],
  agent_session_saveas_operations: ['selected_ranges_enc', 'final_name_enc'],
  agent_session_pipeline_candidates: [
    'content_enc', 'destination_binding_enc', 'source_ranges_enc', 'approval_subject_digest_enc', 'pipeline_proof_enc',
  ],
  agent_session_candidate_transfers: [],
  agent_session_sidebar_sections: [],
  agent_session_vendor_conversations: ['vendor_conversation_id_enc'],
});

export function _resetSchemaCacheForTests(db) {
  SCHEMA_READY.delete(db);
}
