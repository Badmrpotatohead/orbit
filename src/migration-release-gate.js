import { createHash } from 'node:crypto';
import { spawn } from './managed-child-process.js';

export const MIGRATION_RELEASE_STATES = Object.freeze({
  DETECTED: 'migration_detected',
  WAITING_APPROVAL: 'waiting_for_approval',
  VERIFYING_TARGET: 'verifying_target',
  CHECKING_STATUS: 'checking_status',
  APPLYING: 'applying_migration',
  VERIFYING_SCHEMA: 'verifying_schema',
  SAFE: 'safe_to_integrate',
  BLOCKED: 'blocked',
  DEPLOYMENT_FAILED: 'deployment_verification_failed',
});

const SAFETY_CLASSES = new Set(['reversible', 'destructive', 'irreversible', 'operator_approval']);
const APPROVAL_SAFETY_CLASSES = new Set(['destructive', 'irreversible', 'operator_approval']);
const PASSTHROUGH_ENV = Object.freeze([
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'ComSpec',
  'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL',
]);

function nowIso() {
  return new Date().toISOString();
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function globRegex(glob) {
  const source = normalizePath(glob);
  let pattern = '^';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '*' && source[index + 1] === '*') {
      index += 1;
      pattern += source[index + 1] === '/' ? '(?:.*/)?' : '.*';
      if (source[index + 1] === '/') index += 1;
    } else if (char === '*') pattern += '[^/]*';
    else if (char === '?') pattern += '[^/]';
    else pattern += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${pattern}$`);
}

function matchesAny(path, globs) {
  return globs.some(glob => globRegex(glob).test(normalizePath(path)));
}

function commandSpec(value, label, { migrationToken = false, optional = false } = {}) {
  if (value == null && optional) return null;
  const argv = Array.isArray(value)
    ? value
    : Array.isArray(value?.argv)
      ? value.argv
      : null;
  if (!argv || argv.length === 0 || argv.some(part => typeof part !== 'string' || !part.trim())) {
    throw new Error(`${label} must declare a non-empty argv array; shell strings are not allowed`);
  }
  if (migrationToken && !argv.some(part => part.includes('{{migration}}'))) {
    throw new Error(`${label}.argv must contain {{migration}} so only reviewed candidate migrations are applied`);
  }
  const cwd = String(value?.cwd || '.').trim() || '.';
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(cwd) || normalizePath(cwd).split('/').includes('..')) {
    throw new Error(`${label}.cwd must stay inside the configured project root`);
  }
  return {
    argv: argv.map(String),
    timeoutMs: Math.max(1_000, Math.min(30 * 60_000, Number(value?.timeoutMs) || 120_000)),
    cwd,
    format: value?.format === 'json' ? 'json' : 'text',
    appliedField: String(value?.appliedField || 'appliedMigrations'),
    targetField: String(value?.targetField || 'target'),
    expect: value?.expect && typeof value.expect === 'object' ? value.expect : null,
  };
}

function policySource(projectConfig) {
  return projectConfig?.migrationRelease
    ?? projectConfig?.migration_release
    ?? projectConfig?.settings?.migrationRelease
    ?? projectConfig?.settings?.migration_release
    ?? null;
}

export function normalizeMigrationReleasePolicy(projectConfig) {
  const raw = policySource(projectConfig);
  if (raw == null) return { configured: false, enabled: false };
  if (raw === false || raw?.enabled === false) return { configured: true, enabled: false };
  if (raw !== true && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('migrationRelease must be an object, false, or omitted');
  }
  const value = raw === true ? {} : raw;
  if (value.enabled !== true) throw new Error('migrationRelease.enabled must explicitly be true or false');
  const paths = (Array.isArray(value.paths) ? value.paths : Array.isArray(value.migrations) ? value.migrations : [])
    .map(normalizePath).filter(Boolean);
  if (!paths.length) throw new Error('migrationRelease.paths must declare at least one migration path or glob');
  const target = value.target && typeof value.target === 'object' ? value.target : {};
  const targetId = String(target.id || '').trim();
  if (!targetId) throw new Error('migrationRelease.target.id is required');
  const targetVerify = commandSpec(target.verify, 'migrationRelease.target.verify');
  if (targetVerify.format !== 'json') throw new Error('migrationRelease.target.verify.format must be json');
  if (!targetVerify.expect || !Object.hasOwn(targetVerify.expect, 'equals')) {
    throw new Error('migrationRelease.target.verify.expect must positively identify the configured target');
  }
  const commands = value.commands && typeof value.commands === 'object' ? value.commands : {};
  const status = commandSpec(commands.status, 'migrationRelease.commands.status');
  if (status.format !== 'json') throw new Error('migrationRelease.commands.status.format must be json');
  const apply = commandSpec(commands.apply, 'migrationRelease.commands.apply', { migrationToken: true });
  const schemaVerify = commandSpec(commands.schemaVerify ?? commands.schema_verification, 'migrationRelease.commands.schemaVerify');
  const deploymentVerify = commandSpec(commands.deploymentVerify ?? commands.deployment_verification, 'migrationRelease.commands.deploymentVerify', { optional: true });
  const application = String(value.application?.mode || value.application || 'approval').trim().toLowerCase();
  if (!['automatic', 'approval'].includes(application)) throw new Error('migrationRelease.application must be automatic or approval');
  const safetyRaw = value.safety && typeof value.safety === 'object' ? value.safety : {};
  const defaultSafety = String(safetyRaw.default || '').trim().toLowerCase();
  if (!SAFETY_CLASSES.has(defaultSafety)) throw new Error('migrationRelease.safety.default must classify every migration');
  const safetyRules = (Array.isArray(safetyRaw.rules) ? safetyRaw.rules : []).map((rule, index) => {
    const glob = normalizePath(rule?.glob || rule?.path);
    const classification = String(rule?.classification || '').trim().toLowerCase();
    if (!glob || !SAFETY_CLASSES.has(classification)) throw new Error(`migrationRelease.safety.rules[${index}] is invalid`);
    return { glob, classification };
  });
  const requiredEnv = [...new Set((Array.isArray(value.credentials?.requiredEnv) ? value.credentials.requiredEnv : [])
    .map(name => String(name || '').trim()).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))];
  const publicEnv = {};
  for (const [name, envValue] of Object.entries(value.environment?.variables || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof envValue !== 'string') {
      throw new Error('migrationRelease.environment.variables must contain string environment values');
    }
    if (/(?:secret|token|password|api_?key|database_url)/i.test(name)) {
      throw new Error(`migrationRelease.environment.variables.${name} looks secret; declare its name in credentials.requiredEnv instead`);
    }
    publicEnv[name] = envValue;
  }
  const normalized = {
    configured: true,
    enabled: true,
    paths,
    target: { id: targetId, verify: targetVerify },
    commands: { status, apply, schemaVerify, deploymentVerify },
    application,
    safety: { default: defaultSafety, rules: safetyRules },
    credentials: { requiredEnv },
    environment: { variables: publicEnv },
  };
  return { ...normalized, policyHash: createHash('sha256').update(JSON.stringify(normalized)).digest('hex') };
}

export function ensureMigrationReleaseSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_release_gates (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      candidate_commit TEXT NOT NULL,
      integration_base TEXT NOT NULL,
      policy_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      migration_paths_json TEXT NOT NULL,
      safety_json TEXT NOT NULL,
      target_id TEXT NOT NULL,
      applied_migrations_json TEXT NOT NULL DEFAULT '[]',
      approved_at TEXT,
      approved_by TEXT,
      failed_step TEXT,
      failure_code TEXT,
      message TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_migration_release_gate_state
      ON migration_release_gates(project, state, updated_at);
  `);
}

export function readMigrationReleaseGate(db, queueRowId) {
  ensureMigrationReleaseSchema(db);
  return db.prepare('SELECT * FROM migration_release_gates WHERE queue_row_id = ?').get(Number(queueRowId)) || null;
}

function updatePromptMetadata(db, queueRowId, gate) {
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
  if (!row) return;
  const metadata = jsonObject(row.metadata);
  metadata.migrationReleaseGate = gate;
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
}

function publicGate(row) {
  if (!row) return null;
  return {
    state: row.state,
    migrations: JSON.parse(row.migration_paths_json || '[]'),
    safety: JSON.parse(row.safety_json || '{}'),
    targetId: row.target_id,
    failedStep: row.failed_step || null,
    failureCode: row.failure_code || null,
    message: row.message,
    actionRequired: row.state === MIGRATION_RELEASE_STATES.WAITING_APPROVAL
      || row.state === MIGRATION_RELEASE_STATES.BLOCKED
      || row.state === MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED,
    safeNextAction: row.state === MIGRATION_RELEASE_STATES.WAITING_APPROVAL
      ? 'Review the named migrations and approve this release gate.'
      : row.state === MIGRATION_RELEASE_STATES.BLOCKED
        ? 'Correct the named release-policy or environment problem, then retry the same release gate.'
        : row.state === MIGRATION_RELEASE_STATES.SAFE
          ? 'Orbit may integrate the reviewed candidate.'
          : row.state === MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED
            ? 'Inspect the deployment failure, then retry the configured deployment verification.'
          : 'Orbit is running the configured release checks.',
    updatedAt: row.updated_at,
  };
}

function writeGate(db, identity, patch) {
  ensureMigrationReleaseSchema(db);
  const prior = readMigrationReleaseGate(db, identity.queueRowId);
  const at = nowIso();
  const next = {
    project: identity.project,
    candidate_commit: identity.candidateCommit,
    integration_base: identity.integrationBase,
    policy_hash: identity.policyHash,
    state: patch.state,
    migration_paths_json: JSON.stringify(identity.migrations),
    safety_json: JSON.stringify(identity.safety),
    target_id: identity.targetId,
    applied_migrations_json: JSON.stringify(patch.appliedMigrations ?? jsonArray(prior?.applied_migrations_json)),
    approved_at: patch.approvedAt ?? prior?.approved_at ?? null,
    approved_by: patch.approvedBy ?? prior?.approved_by ?? null,
    failed_step: patch.failedStep ?? null,
    failure_code: patch.failureCode ?? null,
    message: patch.message,
    evidence_json: JSON.stringify(patch.evidence || {}),
    created_at: prior?.created_at || at,
    updated_at: at,
    completed_at: patch.state === MIGRATION_RELEASE_STATES.SAFE ? at : null,
  };
  db.prepare(`INSERT INTO migration_release_gates
    (queue_row_id, project, candidate_commit, integration_base, policy_hash, state,
     migration_paths_json, safety_json, target_id, applied_migrations_json,
     approved_at, approved_by, failed_step, failure_code, message, evidence_json,
     created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(queue_row_id) DO UPDATE SET
      project=excluded.project, candidate_commit=excluded.candidate_commit,
      integration_base=excluded.integration_base, policy_hash=excluded.policy_hash,
      state=excluded.state, migration_paths_json=excluded.migration_paths_json,
      safety_json=excluded.safety_json, target_id=excluded.target_id,
      applied_migrations_json=excluded.applied_migrations_json,
      approved_at=excluded.approved_at, approved_by=excluded.approved_by,
      failed_step=excluded.failed_step, failure_code=excluded.failure_code,
      message=excluded.message, evidence_json=excluded.evidence_json,
      updated_at=excluded.updated_at, completed_at=excluded.completed_at`)
    .run(Number(identity.queueRowId), ...Object.values(next));
  const stored = readMigrationReleaseGate(db, identity.queueRowId);
  updatePromptMetadata(db, identity.queueRowId, publicGate(stored));
  return stored;
}

function migrationSafety(policy, migration) {
  const rule = policy.safety.rules.find(item => globRegex(item.glob).test(migration));
  return rule?.classification || policy.safety.default;
}

function secretValues(policy, sourceEnv) {
  return policy.credentials.requiredEnv.map(name => String(sourceEnv[name] || '')).filter(Boolean);
}

export function redactMigrationReleaseText(value, secrets = []) {
  let text = String(value || '');
  for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
    if (secret.length >= 4) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/\b(?:postgres(?:ql)?|mysql):\/\/[^\s"']+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/\b(?:token|password|secret|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, 8_000);
}

function commandEnv(policy, sourceEnv) {
  const env = {};
  for (const name of PASSTHROUGH_ENV) if (sourceEnv[name] != null) env[name] = sourceEnv[name];
  Object.assign(env, policy.environment.variables);
  for (const name of policy.credentials.requiredEnv) if (sourceEnv[name] != null) env[name] = sourceEnv[name];
  return env;
}

function materialize(spec, migration = null) {
  const replace = value => String(value).replaceAll('{{migration}}', migration || '');
  return { ...spec, argv: spec.argv.map(replace), cwd: replace(spec.cwd) };
}

export function defaultMigrationCommandRunner({ projectRoot, spec, env }) {
  const [command, ...args] = spec.argv;
  const cwd = spec.cwd === '.' ? projectRoot : `${projectRoot}/${normalizePath(spec.cwd)}`;
  return new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const appendBounded = (current, chunk) => `${current}${String(chunk || '')}`.slice(-64 * 1024);
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', chunk => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.on('data', chunk => { stderr = appendBounded(stderr, chunk); });
    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ ok: status === 0 && !error, status, stdout, stderr, error: error?.message || null });
    };
    child.once('error', error => finish(null, error));
    child.once('close', status => finish(status));
    timer = setTimeout(() => {
      stderr = appendBounded(stderr, `\nCommand timed out after ${spec.timeoutMs}ms.`);
      try {
        if (!child.kill('SIGKILL')) finish(null, new Error('command timeout'));
      } catch (error) {
        finish(null, error);
      }
    }, spec.timeoutMs);
    timer.unref?.();
  });
}

function parseCommandResult(result, spec, secrets) {
  const stdout = redactMigrationReleaseText(result?.stdout, secrets);
  const stderr = redactMigrationReleaseText(result?.stderr || result?.error, secrets);
  if (!result?.ok) return { ok: false, stdout, stderr, data: null };
  if (spec.format !== 'json') return { ok: true, stdout, stderr, data: null };
  try { return { ok: true, stdout, stderr, data: JSON.parse(String(result.stdout || '{}')) }; }
  catch { return { ok: false, stdout, stderr: 'Command returned unusable JSON output.', data: null }; }
}

function targetMatches(data, spec) {
  const actual = readField(data, spec.targetField);
  return String(actual) === String(spec.expect.equals);
}

function readField(data, field) {
  return String(field || '').split('.').reduce((value, key) => value?.[key], data);
}

function appliedMigrations(data, spec) {
  const value = spec.appliedField.split('.').reduce((current, key) => current?.[key], data);
  return new Set((Array.isArray(value) ? value : []).map(normalizePath));
}

function isApplied(set, migration) {
  const normalized = normalizePath(migration);
  const basename = normalized.split('/').at(-1);
  return set.has(normalized) || set.has(basename);
}

async function changedPaths(projectRoot, base, candidate, runGit) {
  const result = await runGit(projectRoot, ['diff', '--name-only', '-z', base, candidate, '--'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!result?.ok) throw new Error(`candidate diff failed: ${result?.stderr || result?.stdout || 'git diff failed'}`);
  return String(result.stdout || '').split('\0').map(normalizePath).filter(Boolean);
}

function blocked(identity, db, step, code, message, evidence = {}) {
  const stored = writeGate(db, identity, {
    state: MIGRATION_RELEASE_STATES.BLOCKED,
    failedStep: step,
    failureCode: code,
    message,
    evidence,
  });
  return { state: 'release-gated', releaseState: stored.state, blocked: true, message, failedStep: step, failureCode: code, gate: publicGate(stored) };
}

export async function runMigrationReleaseGate({
  db, projectRoot, queueRowId, project, integrationBase, candidateCommit,
  projectConfig = null, approval = false, approvedBy = null,
  runGit, runCommand = defaultMigrationCommandRunner,
  sourceEnv = process.env, beforeExecution = null, log = () => {}, publicationContract = null,
} = {}) {
  if (publicationContract?.reviewOnly) {
    return { state: 'review-only', proceed: true, productionReleaseDeferred: true };
  }
  let policy;
  try { policy = normalizeMigrationReleasePolicy(projectConfig); }
  catch (error) {
    const raw = policySource(projectConfig);
    if (raw == null || raw === false || raw?.enabled === false) return { state: 'not-configured', proceed: true };
    const identity = {
      queueRowId, project, candidateCommit, integrationBase,
      policyHash: 'invalid', migrations: [], safety: {}, targetId: 'unverified',
    };
    return blocked(identity, db, 'policy', 'policy-invalid', `Migration release policy is unusable: ${error.message}`);
  }
  if (!policy.configured || !policy.enabled) return { state: policy.configured ? 'disabled' : 'not-configured', proceed: true };

  let allChanged;
  try { allChanged = await changedPaths(projectRoot, integrationBase, candidateCommit, runGit); }
  catch (error) {
    const identity = { queueRowId, project, candidateCommit, integrationBase, policyHash: policy.policyHash, migrations: [], safety: {}, targetId: policy.target.id };
    return blocked(identity, db, 'detect', 'candidate-diff-failed', error.message);
  }
  const migrations = allChanged.filter(path => matchesAny(path, policy.paths)).sort((left, right) => left.localeCompare(right, 'en'));
  if (!migrations.length) return { state: 'no-migration-change', proceed: true, changedPaths: allChanged };
  const safety = Object.fromEntries(migrations.map(path => [path, migrationSafety(policy, path)]));
  const identity = { queueRowId, project, candidateCommit, integrationBase, policyHash: policy.policyHash, migrations, safety, targetId: policy.target.id };
  let prior = readMigrationReleaseGate(db, queueRowId);
  const sameCandidate = prior?.candidate_commit === candidateCommit && prior?.integration_base === integrationBase && prior?.policy_hash === policy.policyHash;
  if (sameCandidate && prior.state === MIGRATION_RELEASE_STATES.SAFE) {
    return { state: MIGRATION_RELEASE_STATES.SAFE, proceed: true, gate: publicGate(prior), idempotent: true };
  }
  if (!sameCandidate) prior = null;
  writeGate(db, identity, {
    state: MIGRATION_RELEASE_STATES.DETECTED,
    message: `Orbit detected ${migrations.length} configured production migration${migrations.length === 1 ? '' : 's'} and paused before integration.`,
    appliedMigrations: jsonArray(prior?.applied_migrations_json),
  });
  const needsApproval = policy.application === 'approval' || Object.values(safety).some(value => APPROVAL_SAFETY_CLASSES.has(value));
  const approved = Boolean(prior?.approved_at) || approval === true;
  if (needsApproval && !approved) {
    const stored = writeGate(db, identity, {
      state: MIGRATION_RELEASE_STATES.WAITING_APPROVAL,
      message: `Migration release is waiting for explicit operator approval before applying ${migrations.join(', ')} to ${policy.target.id}.`,
      appliedMigrations: JSON.parse(prior?.applied_migrations_json || '[]'),
    });
    return { state: 'release-gated', releaseState: stored.state, blocked: true, approvalRequired: true, message: stored.message, gate: publicGate(stored) };
  }
  const approvedAt = approval === true ? nowIso() : prior?.approved_at;
  const approvedActor = approval === true ? String(approvedBy || 'operator') : prior?.approved_by;
  if (approval === true) {
    writeGate(db, identity, {
      state: MIGRATION_RELEASE_STATES.DETECTED,
      approvedAt,
      approvedBy: approvedActor,
      message: `Operator approval recorded for the reviewed migration release to ${policy.target.id}.`,
    });
  }
  const missingCredentials = policy.credentials.requiredEnv.filter(name => !String(sourceEnv[name] || '').trim());
  if (missingCredentials.length) {
    return blocked(identity, db, 'credentials', 'credentials-missing', `Required migration credentials are unavailable: ${missingCredentials.join(', ')}. Add them through the configured secret environment, then retry.`);
  }
  const secrets = secretValues(policy, sourceEnv);
  const env = commandEnv(policy, sourceEnv);
  const execute = async (phase, spec, migration = null) => {
    try {
      return parseCommandResult(await runCommand({
        phase, migration, projectRoot, spec: materialize(spec, migration), env,
      }), spec, secrets);
    } catch (error) {
      return { ok: false, stdout: '', stderr: redactMigrationReleaseText(error?.message || error, secrets), data: null };
    }
  };

  if (typeof beforeExecution === 'function') {
    try { await beforeExecution({ migrations, targetId: policy.target.id }); }
    catch (error) {
      return blocked(identity, db, 'release-order', 'release-lock-failed', `Could not enter the deterministic release order: ${redactMigrationReleaseText(error?.message || error, secrets)}`);
    }
  }

  writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.VERIFYING_TARGET, approvedAt, approvedBy: approvedActor, message: `Verifying that the sanctioned command targets ${policy.target.id}.` });
  const target = await execute('target', policy.target.verify);
  if (!target.ok) return blocked(identity, db, 'target', 'target-verification-failed', `Migration target verification failed for ${policy.target.id}.`, { commandFailed: true });
  if (!targetMatches(target.data, policy.target.verify)) return blocked(identity, db, 'target', 'target-ambiguous', `Migration target could not be positively identified as ${policy.target.id}.`);

  writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.CHECKING_STATUS, approvedAt, approvedBy: approvedActor, message: `Checking current migration status on ${policy.target.id}.` });
  let status = await execute('status-before', policy.commands.status);
  if (!status.ok) return blocked(identity, db, 'status-before', 'status-command-failed', 'The configured migration status command failed before apply.', { commandFailed: true });
  if (String(readField(status.data, policy.commands.status.targetField) ?? '') !== policy.target.id) return blocked(identity, db, 'status-before', 'status-target-mismatch', `Migration status did not identify ${policy.target.id}.`);
  const alreadyApplied = appliedMigrations(status.data, policy.commands.status);
  const applied = new Set(JSON.parse(prior?.applied_migrations_json || '[]').map(normalizePath));
  for (const migration of migrations) {
    // The live status command is authoritative on retry. Durable apply
    // evidence is useful for observability, but never proves that a migration
    // transaction actually committed on the configured target.
    if (isApplied(alreadyApplied, migration)) {
      applied.add(migration);
      continue;
    }
    writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.APPLYING, approvedAt, approvedBy: approvedActor, appliedMigrations: [...applied], message: `Applying reviewed migration ${migration} to ${policy.target.id}.` });
    const result = await execute('apply', policy.commands.apply, migration);
    if (!result.ok) return blocked(identity, db, 'apply', 'apply-command-failed', `Applying ${migration} failed. Fix the reported command issue, then retry; already-applied migrations will be recognized.`, { migration, commandFailed: true });
    applied.add(migration);
    writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.APPLYING, approvedAt, approvedBy: approvedActor, appliedMigrations: [...applied], message: `Applied ${migration}; continuing the deterministic migration sequence.` });
  }

  writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.VERIFYING_SCHEMA, approvedAt, approvedBy: approvedActor, appliedMigrations: [...applied], message: `Verifying migration status and application schema compatibility on ${policy.target.id}.` });
  status = await execute('status-after', policy.commands.status);
  if (!status.ok) return blocked(identity, db, 'status-after', 'status-command-failed', 'The configured migration status command failed after apply.', { commandFailed: true });
  if (String(readField(status.data, policy.commands.status.targetField) ?? '') !== policy.target.id) return blocked(identity, db, 'status-after', 'status-target-mismatch', `Post-apply migration status did not identify ${policy.target.id}.`);
  const verifiedApplied = appliedMigrations(status.data, policy.commands.status);
  const missingAfterApply = migrations.filter(migration => !isApplied(verifiedApplied, migration));
  if (missingAfterApply.length) return blocked(identity, db, 'status-after', 'migration-drift', `Migration status still reports unapplied candidate migrations: ${missingAfterApply.join(', ')}.`, { missingMigrations: missingAfterApply });
  const schema = await execute('schema-verify', policy.commands.schemaVerify);
  if (!schema.ok) return blocked(identity, db, 'schema-verify', 'schema-drift', 'The configured schema/prebuild compatibility check failed. Integration remains blocked.', { commandFailed: true });
  const stored = writeGate(db, identity, { state: MIGRATION_RELEASE_STATES.SAFE, approvedAt, approvedBy: approvedActor, appliedMigrations: [...applied], message: `Migration status and schema compatibility passed for ${policy.target.id}; safe to integrate.`, evidence: { verifiedMigrationCount: migrations.length } });
  log(`[migration-release] q${queueRowId}: ${migrations.length} migration(s) verified for ${policy.target.id}; safe to integrate`);
  return { state: stored.state, proceed: true, gate: publicGate(stored), migrations };
}

export async function verifyMigrationDeployment({
  db, projectRoot, queueRowId, projectConfig, runCommand = defaultMigrationCommandRunner,
  sourceEnv = process.env, publicationContract = null,
} = {}) {
  if (publicationContract?.reviewOnly) {
    return { configured: false, ok: true, skipped: true, productionReleaseDeferred: true };
  }
  let policy;
  try { policy = normalizeMigrationReleasePolicy(projectConfig); }
  catch (error) {
    const raw = policySource(projectConfig);
    if (raw == null || raw === false || raw?.enabled === false) return { configured: false, ok: true, skipped: true };
    return { configured: true, ok: false, code: 'policy-invalid', message: `Deployment verification policy is unusable: ${error.message}` };
  }
  if (!policy.configured || !policy.enabled) return { configured: false, ok: true, skipped: true };
  const gate = readMigrationReleaseGate(db, queueRowId);
  if (!gate || ![MIGRATION_RELEASE_STATES.SAFE, MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED].includes(gate.state)) {
    return { configured: false, ok: true, skipped: true };
  }
  if (!policy.commands.deploymentVerify) return { configured: false, ok: true, skipped: true };
  const missing = policy.credentials.requiredEnv.filter(name => !String(sourceEnv[name] || '').trim());
  if (missing.length) return { configured: true, ok: false, code: 'credentials-missing', message: `Deployment verification credentials are unavailable: ${missing.join(', ')}.` };
  let rawResult;
  try {
    rawResult = await runCommand({
      phase: 'deployment-verify', projectRoot,
      spec: materialize(policy.commands.deploymentVerify),
      env: commandEnv(policy, sourceEnv),
    });
  } catch (error) {
    rawResult = { ok: false, error: error?.message || String(error) };
  }
  const result = parseCommandResult(rawResult, policy.commands.deploymentVerify, secretValues(policy, sourceEnv));
  if (result.ok) {
    if (gate.state === MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED) {
      const identity = {
        queueRowId, project: gate.project, candidateCommit: gate.candidate_commit,
        integrationBase: gate.integration_base, policyHash: gate.policy_hash,
        migrations: JSON.parse(gate.migration_paths_json || '[]'), safety: JSON.parse(gate.safety_json || '{}'), targetId: gate.target_id,
      };
      writeGate(db, identity, {
        state: MIGRATION_RELEASE_STATES.SAFE,
        message: 'Configured deployment verification passed after integration and publication.',
        appliedMigrations: JSON.parse(gate.applied_migrations_json || '[]'),
        evidence: { deploymentVerified: true },
      });
    }
    return { configured: true, ok: true, message: 'Configured deployment verification passed.' };
  }
  const identity = {
    queueRowId, project: gate.project, candidateCommit: gate.candidate_commit,
    integrationBase: gate.integration_base, policyHash: gate.policy_hash,
    migrations: JSON.parse(gate.migration_paths_json || '[]'), safety: JSON.parse(gate.safety_json || '{}'), targetId: gate.target_id,
  };
  writeGate(db, identity, {
    state: MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED,
    failedStep: 'deployment-verify', failureCode: 'deployment-verification-failed',
    message: 'Integration and publication succeeded, but configured deployment verification failed.',
    appliedMigrations: JSON.parse(gate.applied_migrations_json || '[]'),
    evidence: { commandFailed: true },
  });
  return { configured: true, ok: false, code: 'deployment-verification-failed', message: 'Integration and publication succeeded, but configured deployment verification failed.' };
}
