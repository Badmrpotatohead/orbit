// Durable reference-delta scan outcomes (#7402).
//
// These dispositions are row-processing state, not user settings. Keep the
// latest disposition beside the queue in SQLite so config.json stays bounded.
// Historical snapshots were never read; the queue row remains the authority
// for the prompt content, summary, status, commit evidence, and timestamps.

const LEGACY_ORBIT_LEDGER_KEY = 'referenceDeltaOutcomeLedger';

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function promptId(value) {
  return String(value || '').trim().replace(/^#/, '').match(/^(\d+[a-z]*)/i)?.[1]?.toLowerCase() || '';
}

function normalizeIdentity(key, outcome) {
  const explicit = String(outcome?.rowIdentity || '').trim().toLowerCase();
  if (/^(?:row:\d+|prompt:\d+[a-z]*)$/i.test(explicit)) return explicit;
  const raw = String(key || '').trim().toLowerCase();
  if (/^(?:row:\d+|prompt:\d+[a-z]*)$/i.test(raw)) return raw;
  const number = promptId(outcome?.promptNumber || raw);
  return number ? `prompt:${number}` : '';
}

// Persist only fields used by the scan/retry consumers. In particular, omit
// history (the source of the multi-megabyte growth), classifier prose, and
// duplicated row identity. Those values have no reader in the application.
export function durableReferenceDeltaOutcome(outcome = {}, { promptNumber = '' } = {}) {
  const number = promptId(outcome?.promptNumber || promptNumber);
  const result = {
    outcome: String(outcome?.outcome || ''),
    policyVersion: Number(outcome?.policyVersion || 0),
    terminal: outcome?.terminal === true,
  };
  if (number) result.promptNumber = number;
  if (outcome?.rowFingerprint != null) result.rowFingerprint = String(outcome.rowFingerprint);
  return result;
}

export function ensureReferenceDeltaOutcomeSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS reference_delta_outcomes (
      project       TEXT NOT NULL,
      row_identity  TEXT NOT NULL,
      prompt_number TEXT,
      payload       TEXT NOT NULL,
      source_at     TEXT,
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (project, row_identity)
    );
    CREATE INDEX IF NOT EXISTS idx_reference_delta_outcomes_project_prompt
      ON reference_delta_outcomes(project, prompt_number);
  `);
}

function upsertStatement(database) {
  return database.prepare(`
    INSERT INTO reference_delta_outcomes
      (project, row_identity, prompt_number, payload, source_at, updated_at)
    VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(project, row_identity) DO UPDATE SET
      prompt_number = excluded.prompt_number,
      payload = excluded.payload,
      source_at = excluded.source_at,
      updated_at = excluded.updated_at
    WHERE reference_delta_outcomes.source_at IS NULL
       OR (excluded.source_at IS NOT NULL
           AND excluded.source_at >= reference_delta_outcomes.source_at)
  `);
}

export function saveReferenceDeltaOutcomes(database, projectSlug, outcomes = {}) {
  ensureReferenceDeltaOutcomeSchema(database);
  const project = String(projectSlug || '').trim().toLowerCase();
  if (!project || !isRecord(outcomes)) return { attempted: 0, changed: 0, skipped: 0 };
  const upsert = upsertStatement(database);
  const write = database.transaction(() => {
    let attempted = 0;
    let changed = 0;
    let skipped = 0;
    const effective = new Map();
    for (const [key, outcome] of Object.entries(outcomes)) {
      if (!isRecord(outcome)) {
        skipped += 1;
        continue;
      }
      const identity = normalizeIdentity(key, outcome);
      if (!identity) {
        skipped += 1;
        continue;
      }
      // Some legacy ledgers contain both "6852" and "prompt:6852". The
      // existing reader always preferred the stable prefixed key, so preserve
      // that exact behavior while collapsing the dead alias to one row.
      if (!effective.has(identity) || /^(?:row:\d+|prompt:\d+[a-z]*)$/i.test(key)) {
        effective.set(identity, { identity, outcome });
      }
    }
    for (const { identity, outcome } of effective.values()) {
      const promptNumber = promptId(outcome.promptNumber || (identity.startsWith('prompt:') ? identity.slice(7) : ''));
      const payload = durableReferenceDeltaOutcome(outcome, { promptNumber });
      attempted += 1;
      changed += upsert.run(
        project,
        identity,
        promptNumber || null,
        JSON.stringify(payload),
        typeof outcome.at === 'string' && outcome.at ? outcome.at : null,
      ).changes || 0;
    }
    return { attempted, changed, skipped };
  });
  return write.immediate();
}

export function loadReferenceDeltaOutcomeLedger(database, projectSlug) {
  ensureReferenceDeltaOutcomeSchema(database);
  const project = String(projectSlug || '').trim().toLowerCase();
  if (!project) return {};
  const ledger = {};
  for (const row of database.prepare(`
    SELECT row_identity, payload
      FROM reference_delta_outcomes
     WHERE project = ?
  `).all(project)) {
    try {
      const parsed = JSON.parse(row.payload);
      if (isRecord(parsed)) ledger[row.row_identity] = parsed;
    } catch {
      // A malformed row is treated as absent so the ordinary scan repairs it.
    }
  }
  return ledger;
}

export function referenceDeltaOutcomeCounts(database) {
  ensureReferenceDeltaOutcomeSchema(database);
  return Object.fromEntries(database.prepare(`
    SELECT project, COUNT(*) AS entries
      FROM reference_delta_outcomes
     GROUP BY project
     ORDER BY project
  `).all().map(row => [row.project, Number(row.entries || 0)]));
}

export function legacyReferenceDeltaOutcomeLedgers(config = {}) {
  const current = isRecord(config?.settings?.referenceDelta?.outcomeLedger)
    ? config.settings.referenceDelta.outcomeLedger
    : {};
  const ledgers = {};
  for (const [project, ledger] of Object.entries(current)) {
    if (isRecord(ledger)) ledgers[String(project).trim().toLowerCase()] = ledger;
  }
  const legacyOrbit = config?.settings?.[LEGACY_ORBIT_LEDGER_KEY];
  if (isRecord(legacyOrbit)) {
    ledgers.orbit = { ...legacyOrbit, ...(ledgers.orbit || {}) };
  }
  return ledgers;
}

export function migrateReferenceDeltaOutcomeLedgers(database, config = {}) {
  ensureReferenceDeltaOutcomeSchema(database);
  const ledgers = legacyReferenceDeltaOutcomeLedgers(config);
  const projectCounts = {};
  const storedProjectCounts = {};
  let sourceEntries = 0;
  let storedEntries = 0;
  let changed = 0;
  // Each project is atomic. If a later project fails, config cleanup is not
  // attempted and the complete source remains available for an idempotent retry.
  for (const [project, ledger] of Object.entries(ledgers)) {
    const result = saveReferenceDeltaOutcomes(database, project, ledger);
    if (result.skipped > 0) {
      throw new Error(`Reference-delta migration refused to discard ${result.skipped} invalid ${project} outcome(s)`);
    }
    projectCounts[project] = Object.keys(ledger).length;
    storedProjectCounts[project] = result.attempted;
    sourceEntries += projectCounts[project];
    storedEntries += result.attempted;
    changed += result.changed;
  }
  return { sourceEntries, storedEntries, changed, projectCounts, storedProjectCounts };
}

export function removeLegacyReferenceDeltaOutcomeLedgers(config = {}) {
  const settings = config?.settings;
  if (!isRecord(settings)) return false;
  let changed = false;
  const state = settings.referenceDelta;
  if (isRecord(state) && Object.prototype.hasOwnProperty.call(state, 'outcomeLedger')) {
    delete state.outcomeLedger;
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(settings, LEGACY_ORBIT_LEDGER_KEY)) {
    delete settings[LEGACY_ORBIT_LEDGER_KEY];
    changed = true;
  }
  return changed;
}
