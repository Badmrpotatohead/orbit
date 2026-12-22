// Operator-reviewed, one-use command sequence for a single queued MCP worker.
// This store contains command intents and vault aliases, never vault values or
// the working-session/grant bearer handles. A consumed step is durable before
// its child process starts; an interrupted execution cannot be replayed.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { orbitDir } from './paths.js';
import { validateExecCommand } from './shell-exec-policy.js';
import { resolveVaultEnv } from './vault-boundary.js';

const MAX_STEPS = 8;
const MAX_LIFETIME_MS = 15 * 60_000;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const digest = value => createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value)).digest('hex');
const same = (left, right) => {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
};
const fail = (error, message) => ({ ok: false, error, message });
const inside = (path, root) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
};

function commandIntent(command, workspace) {
  if (typeof command !== 'string' || !command || command !== command.trim() || command.length > 4096) {
    return fail('vault_grant_disallowed_command', 'Use one exact, nonempty allowlisted command per step.');
  }
  const checked = validateExecCommand(command, { cwd: workspace });
  if (checked.error || checked.approvalRequired || checked.apolloTestArgs || checked.file !== 'node') {
    return fail('vault_grant_disallowed_command', 'Delegated commands must be allowlisted node script invocations without approval or shell expansion.');
  }
  const script = checked.args?.[0];
  if (!script || script.startsWith('-') || isAbsolute(script)) {
    return fail('vault_grant_disallowed_command', 'A delegated node command must name one relative script file.');
  }
  try {
    const root = realpathSync(workspace);
    const full = realpathSync(resolve(root, script));
    if (!inside(full, root) || !statSync(full).isFile()) throw new Error('outside workspace');
    return { ok: true, command, script: relative(root, full), scriptHash: digest(readFileSync(full)) };
  } catch {
    return fail('vault_grant_disallowed_command', 'The script must exist as a regular file inside the bound working session.');
  }
}

export function createVaultExecDelegationStore({
  storePath = join(orbitDir, 'vault-exec-delegations.json'),
  auditPath = join(orbitDir, 'logs', 'vault-exec-delegations.jsonl'),
  now = () => Date.now(),
} = {}) {
  let records = null;
  const load = () => {
    if (records) return;
    try {
      const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
      if (parsed.version !== 1 || !Array.isArray(parsed.grants)) throw new Error('invalid store');
      records = parsed.grants;
    } catch (error) {
      if (error?.code === 'ENOENT') records = [];
      else throw new Error('Vault delegation store is unavailable.');
    }
  };
  const persist = () => {
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
    const temp = `${storePath}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, grants: records }), { mode: 0o600 });
    renameSync(temp, storePath);
  };
  const audit = (grant, event, step = null, reason = null) => {
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
    appendFileSync(auditPath, `${JSON.stringify({
      at: new Date(now()).toISOString(), grant: grant?.idHash?.slice(0, 16) || null,
      queueRowId: grant?.queueRowId ?? null, project: grant?.project ?? null,
      nodeId: grant?.nodeId ?? null, event, step, reason,
    })}\n`, { mode: 0o600 });
  };
  const refuse = (grant, error, message, step = null) => {
    audit(grant, error === 'vault_grant_replay' ? 'replay' : 'refused', step, error);
    return fail(error, message);
  };

  function create({ authorization, operatorKey, queueRow, session, sessionHandle,
    project, nodeId, steps, expiresAt, dryRun = false }) {
    if (authorization?.authority !== 'operator' || !operatorKey) {
      return fail('vault_grant_operator_required', 'A validated operator must approve the grant.');
    }
    if (!session || session.projectSlug !== project || session.nodeId !== nodeId
        || !session.callerKey?.startsWith('token:') || session.state !== 'active') {
      return fail('vault_grant_session_mismatch', 'The selected worker session is not active on this project and node.');
    }
    if (!queueRow || Number(queueRow.id) < 1 || queueRow.project !== project || queueRow.status !== 'running') {
      return fail('vault_grant_stale', 'The exact queue row must be running in the selected project.');
    }
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) {
      return fail('vault_grant_sequence_drift', `Review between 1 and ${MAX_STEPS} ordered command steps.`);
    }
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now() || expiry > now() + MAX_LIFETIME_MS) {
      return fail('vault_grant_expired', 'Expiry must be in the next 15 minutes.');
    }
    const intents = [];
    for (const item of steps) {
      const intent = commandIntent(item?.command, session.worktreePath);
      if (!intent.ok) return intent;
      const env = item?.vaultEnv;
      if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.keys(env).length) {
        return fail('vault_grant_disallowed_env', 'Each delegated command must name at least one vault environment mapping.');
      }
      for (const [name, alias] of Object.entries(env)) {
        if (!ENV_RE.test(name)) return fail('vault_grant_disallowed_env', 'An environment variable name is invalid.');
        if (typeof alias !== 'string' || !SERVICE_RE.test(alias)) return fail('vault_grant_disallowed_service', 'A vault service alias is invalid.');
      }
      intents.push({ command: intent.command, script: intent.script, scriptHash: intent.scriptHash,
        vaultEnv: Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) });
    }
    if (!dryRun) load();
    const handle = dryRun ? null : `ovg_${randomBytes(32).toString('base64url')}`;
    const grant = {
      idHash: handle ? digest(handle) : null, operatorKey, queueRowId: Number(queueRow.id), project, nodeId,
      actorKey: session.callerKey, sessionId: session.id, sessionHash: digest(sessionHandle),
      workspace: realpathSync(session.worktreePath), contentHash: digest(queueRow.content),
      contentRevision: queueRow.vaultContentRevision,
      steps: intents, nextStep: 0, createdAt: now(), expiresAt: expiry, state: 'active',
    };
    if (!dryRun) {
      records.push(grant);
      persist();
      audit(grant, 'created');
    }
    return { ok: true, ...(handle ? { grant: handle } : { preview: true }), queue_row_id: grant.queueRowId, project, node_id: nodeId,
      working_session: sessionHandle, steps: intents.map(({ command, vaultEnv }, index) => ({ step: index + 1, command, vaultEnv })),
      step_count: intents.length, expires_at: new Date(expiry).toISOString(), one_use: true,
      message: 'This worker can run only these ordered steps once. Vault values enter each child process only; the worker cannot view or reuse them.' };
  }

  function consume({ grantHandle, step, command, vaultEnv, authorization, actorKey,
    project, nodeId, session, sessionHandle, queueRow }) {
    load();
    const grant = records.find(item => same(item.idHash, digest(grantHandle || '')));
    if (!grant) return refuse(null, 'vault_grant_missing', 'An operator grant for this exact command is required.', step);
    if (authorization?.authority !== 'project-agent' || authorization.credentialKind !== 'project-token'
        || actorKey !== grant.actorKey || authorization.requestedProject !== grant.project) {
      return refuse(grant, 'vault_grant_actor_mismatch', 'The grant belongs to another authenticated worker.', step);
    }
    if (grant.project !== project || grant.nodeId !== nodeId || queueRow?.id !== grant.queueRowId
        || queueRow?.project !== grant.project) {
      return refuse(grant, 'vault_grant_project_mismatch', 'The queue row, project, or node differs from the approved grant.', step);
    }
    let workspaceMatches = false;
    try { workspaceMatches = realpathSync(session?.worktreePath || '') === grant.workspace; } catch { /* fail closed */ }
    if (!session || session.id !== grant.sessionId || digest(sessionHandle || '') !== grant.sessionHash
        || session.state !== 'active' || !workspaceMatches) {
      return refuse(grant, 'vault_grant_session_mismatch', 'Use the exact active working session approved by the operator.', step);
    }
    if (now() >= grant.expiresAt || grant.state === 'expired') {
      if (grant.state !== 'expired') {
        grant.state = 'expired'; persist(); audit(grant, 'expired');
      }
      return refuse(grant, 'vault_grant_expired', 'The operator grant has expired.', step);
    }
    if (grant.state !== 'active' || step <= grant.nextStep) {
      return refuse(grant, 'vault_grant_replay', 'That command step has already been consumed.', step);
    }
    if (step !== grant.nextStep + 1 || !grant.steps[step - 1]) {
      return refuse(grant, 'vault_grant_sequence_drift', 'Run the next approved command step in order.', step);
    }
    if (queueRow.status !== 'running' || digest(queueRow.content) !== grant.contentHash
        || queueRow.vaultContentRevision !== grant.contentRevision) {
      return refuse(grant, 'vault_grant_stale', 'The queue row status or content changed after approval.', step);
    }
    const expected = grant.steps[step - 1];
    if (command !== expected.command) return refuse(grant, 'vault_grant_disallowed_command', 'The command differs from the approved intent.', step);
    if (JSON.stringify(Object.entries(vaultEnv || {}).sort()) !== JSON.stringify(Object.entries(expected.vaultEnv).sort())) {
      return refuse(grant, 'vault_grant_disallowed_env_service', 'The environment names or vault service aliases differ from approval.', step);
    }
    const current = commandIntent(command, grant.workspace);
    if (!current.ok || current.script !== expected.script || current.scriptHash !== expected.scriptHash) {
      return refuse(grant, 'vault_grant_stale', 'The approved command script changed after approval.', step);
    }
    grant.nextStep = step;
    if (step === grant.steps.length) grant.state = 'complete';
    persist(); // durable, one-use reservation before vault resolution or spawn
    audit(grant, 'consumed', step);
    return { ok: true, step, vaultEnv: expected.vaultEnv };
  }

  function recordOutcome(grantHandle, step, succeeded) {
    load();
    const grant = records.find(item => same(item.idHash, digest(grantHandle || '')));
    if (!grant || step > grant.nextStep || step < 1) return;
    audit(grant, succeeded ? (step === grant.steps.length ? 'completed' : 'step_finished') : 'step_failed', step);
  }

  return { create, consume, recordOutcome };
}

export function redactDelegatedVaultResult(result, env) {
  const values = Object.values(env || {}).filter(value => typeof value === 'string' && value);
  const redact = value => {
    if (typeof value === 'string') {
      return values.reduce((text, secret) => text.split(secret).join('[VAULT:REDACTED]'), value);
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [redact(key), redact(child)]));
    }
    return value;
  };
  return redact(result);
}

export async function executeDelegatedVaultStep({ store, request, getSecret, execute }) {
  const consumed = store.consume(request);
  if (!consumed.ok) return consumed;
  let resolved;
  try {
    resolved = resolveVaultEnv(consumed.vaultEnv, { getSecret, projectSlug: request.project });
  } catch {
    store.recordOutcome(request.grantHandle, request.step, false);
    return fail('vault_grant_provider_failure', 'Vault provider failure; no process started.');
  }
  if (resolved.error || Object.values(resolved.env).some(value => typeof value !== 'string' || !value)) {
    store.recordOutcome(request.grantHandle, request.step, false);
    return fail('vault_grant_provider_failure', 'The selected vault service is unavailable; no process started.');
  }
  try {
    const result = await execute(request.command, request.session.worktreePath, { env: resolved.env });
    store.recordOutcome(request.grantHandle, request.step, !result?.error && result?.exitCode !== null && (result?.exitCode === undefined || result.exitCode === 0));
    return { ok: true, result: redactDelegatedVaultResult(result, resolved.env) };
  } catch {
    store.recordOutcome(request.grantHandle, request.step, false);
    return fail('vault_grant_provider_failure', 'The approved process failed; its step cannot be replayed.');
  }
}
