'use strict';

// Strict wire schemas for context/specs/triage-bridge-contract-v1.md.
// Tests exercise every example= and invalid= fence in that immutable mirror.
const string = value => typeof value === 'string';
const bounded = max => value => string(value) && value.length > 0 && value.length <= max;
const bool = value => typeof value === 'boolean';
const integer = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => integer(value) && value > 0;
const nullable = check => value => value === null || check(value);
const optional = check => ({ optional: true, check });
const rowId = value => string(value) && /^[1-9]\d*$/.test(value);
const uuid = value => string(value) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const token = value => string(value) && /^[a-z][a-z0-9_-]*$/.test(value);
const timestamp = value => string(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const object = fields => value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => Object.hasOwn(fields, key)) && Object.entries(fields).every(([key, rule]) =>
    rule.optional && !Object.hasOwn(value, key) || (rule.check || rule)(value[key]));
const array = check => value => Array.isArray(value) && value.every(check);
const project = object({ slug: bounded(120), name: bounded(200), publishMode: token });
const moduleInfo = object({ id: uuid, name: bounded(200), project: nullable(bounded(120)), activeKey: nullable(object({ id: uuid })) });
const baseReport = {
  orbitRowId: rowId, retryOfQueueId: nullable(rowId), replacedByQueueId: nullable(rowId), rootQueueRowId: nullable(rowId),
  headQueueId: optional(nullable(rowId)), promptNumber: nullable(bounded(120)), readbackVersion: value => value === 1 || value === 2,
  phase: nullable(token), status: token, verdict: nullable(token), deliveryStatus: nullable(token),
  implementationCompleteness: nullable(token), verificationStatus: nullable(token),
  commitHash: nullable(value => string(value) && /^[a-f0-9]{7,64}$/i.test(value)),
  pushRef: nullable(value => string(value) && /^[A-Za-z0-9_.-][A-Za-z0-9_./:-]*$/.test(value) && !/^[A-Za-z]:/.test(value)),
  pushConfirmedAt: nullable(timestamp), startedAt: nullable(timestamp), completedAt: nullable(timestamp),
  reportSummary: nullable(value => string(value) && value.length <= 4000),
};
const schemas = {
  modulesResponse: object({ modules: array(moduleInfo) }),
  ensureModuleRequest: object({ name: bounded(200), letter: optional(bounded(4)), description: optional(value => string(value) && value.length <= 2000) }),
  ensureModuleResponse: object({ module: moduleInfo }),
  makeKeyRequest: object({ requestId: uuid, expectedActiveKeyId: nullable(uuid) }),
  makeKeyResponse: object({ id: uuid, publicKey: bounded(512), secret: bounded(512) }),
  mapModuleRequest: object({ project: bounded(120) }),
  ticketsResponse: object({ tickets: value => array(object({ number: positive, subject: bounded(500), stage: bounded(120), category: nullable(bounded(120)), createdAt: timestamp }))(value) && value.length <= 20 }),
  pairRequest: object({ code: value => string(value) && /^TRG-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(value),
    installLabel: bounded(120), orbitVersion: bounded(80), pluginVersion: bounded(80) }),
  pairResponse: object({ installId: uuid, token: bounded(512), workspace: object({ name: bounded(200), handle: bounded(120) }) }),
  heartbeatRequest: object({ orbitVersion: bounded(80), pluginVersion: bounded(80), capabilities: object({ readbackV2: bool }),
    projects: array(project), paused: bool, pendingCount: integer }),
  heartbeatResponse: object({ pollAfterSec: positive, minPluginVersion: bounded(80) }),
  workResponse: object({ claimable: array(object({ fixRequestId: uuid,
    externalRef: value => string(value) && /^trg:[0-9a-f-]{36}:[0-9a-f-]{36}$/i.test(value),
    project: bounded(120), title: bounded(160), body: bounded(20000),
    origin: optional(nullable(value => bounded(120)(value) && !/[\r\n\u2028\u2029]/.test(value))) })),
    track: array(object({ fixRequestId: uuid, orbitRowId: rowId, requestReport: optional(bool) })), pollAfterSec: positive,
    projectCatalogHash: optional(value => string(value) && /^[a-f0-9]{64}$/.test(value)) }),
  claimResponse: object({ fixRequestId: uuid, leaseExpiresAt: timestamp }),
  queuedRequest: object({ orbitRowId: rowId, promptNumber: nullable(bounded(120)), phase: nullable(token), status: token, deduplicated: bool }),
  rejectedRequest: object({ reason: value => ['unknown_project', 'not_allowed', 'header_gate', 'too_long', 'queue_error'].includes(value), message: bounded(4000) }),
  reportRequest: value => object({ found: value => value === false, orbitRowId: rowId })(value) || object(baseReport)(value),
  ackResponse: object({ ok: value => value === true }),
  unpairResponse: object({ revoked: value => value === true }),
  errorResponse: object({ error: bounded(120), message: optional(bounded(4000)), retryAfterSec: optional(positive) }),
};

function validate(name, value) {
  if (!schemas[name]?.(value)) throw new Error(`Invalid Triage ${name}.`);
  return value;
}
module.exports = { validate };
