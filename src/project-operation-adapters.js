import { PROJECT_OPERATION_TYPES } from './project-operation-types.js';

const PAYLOAD_FIELDS = Object.freeze({
  'queue.create': ['content', 'model', 'metadata', 'status'],
  'queue.status': ['resourceId'],
  'queue.output': ['resourceId', 'cursor', 'limit'],
  'queue.cancel': ['resourceId', 'expectedGeneration'],
  'queue.reconcile': ['resourceId', 'cursor', 'limit'],
  'git.read': ['action', 'base', 'relativePath', 'limit', 'cursor', 'options'],
  'git.mutate': ['action', 'expectedHead', 'target', 'message', 'relativePaths', 'options'],
  'file.read': ['relativePath', 'maxBytes', 'cursor', 'expectedDigest'],
  'file.write': ['relativePath', 'content', 'encoding', 'expectedDigest', 'expectedGeneration'],
  'file.delete': ['relativePath', 'expectedDigest', 'expectedGeneration'],
  'watch.subscribe': ['relativePath', 'cursor', 'maxEvents'],
  'watch.replay': ['resourceId', 'cursor', 'maxEvents'],
  'watch.resnapshot': ['resourceId', 'cursor', 'maxEntries'],
  'agent.start': ['agent', 'queueResourceId', 'model', 'input', 'options'],
  'agent.status': ['resourceId'],
  'agent.cancel': ['resourceId', 'expectedGeneration'],
  'pty.create': ['agentResourceId', 'cols', 'rows', 'shellRole'],
  'pty.input': ['resourceId', 'input', 'expectedGeneration'],
  'pty.resize': ['resourceId', 'cols', 'rows', 'expectedGeneration'],
  'pty.output': ['resourceId', 'cursor', 'limit'],
  'pty.close': ['resourceId', 'expectedGeneration'],
  'server.start': ['serverName', 'expectedGeneration', 'protocol', 'authorityPort', 'bindClass'],
  'server.stop': ['serverName', 'expectedGeneration', 'serverId', 'executionId', 'processStartIdentity', 'expectedEndpointGeneration', 'idempotencyKey', 'callerNodeId'],
  'server.restart': ['serverName', 'expectedGeneration', 'serverId', 'executionId', 'processStartIdentity', 'expectedEndpointGeneration', 'idempotencyKey', 'callerNodeId', 'protocol', 'authorityPort', 'bindClass'],
  'server.status': [
    'serverName',
    'expectedEndpointGeneration',
    'reachabilityNonce',
    'serverId',
    'executionId',
    'processStartIdentity',
    'authorityNodeId',
    'networkNamespaceId',
    'protocol',
    'authorityPort',
    'bindClass',
    'readiness',
    'endpointGeneration',
  ],
  'server.logs': ['serverName', 'cursor', 'limit'],
  'release.start': ['targetId', 'uploadIntent', 'version', 'expectedGeneration'],
  'release.cancel': ['resourceId', 'expectedGeneration'],
  'release.status': ['resourceId'],
  'release.results': ['resourceId', 'cursor', 'limit'],
  'vault.status': ['requiredReferences'],
  'settings.read': ['keys'],
  'settings.write': ['patch', 'expectedGeneration'],
  'managed-command.read': ['serverName'],
  'managed-command.write': ['serverName', 'commandRecord', 'approvalAction', 'expectedGeneration'],
  'release-command.read': ['role'],
  'release-command.write': ['role', 'commandRecord', 'approvalAction', 'expectedGeneration'],
});

const OPERATION_METHOD = Object.freeze(Object.fromEntries(
  PROJECT_OPERATION_TYPES.map((type) => {
    const [family, action] = type.split('.');
    return [type, [family, action]];
  }),
));

function assertPayload(type, payload) {
  const allowed = new Set(PAYLOAD_FIELDS[type] || []);
  const unknown = Object.keys(payload || {}).filter((key) => !allowed.has(key));
  if (unknown.length) {
    const error = new Error(`Unsupported ${type} payload fields: ${unknown.join(', ')}`);
    error.code = 'protocol_incompatible';
    throw error;
  }
}

function localAuthorityInput(authority) {
  if (!authority?.project || !authority?.slug || !authority?.canonicalPath) {
    const error = new Error('The resolved local project authority is incomplete.');
    error.code = 'project_unavailable';
    throw error;
  }
  return Object.freeze({
    projectId: authority.projectId,
    registrationId: authority.registrationId,
    registrationRevision: authority.registrationRevision,
    authorityNodeId: authority.authorityNodeId,
    requesterNodeId: authority.requesterNodeId || null,
    slug: authority.slug,
    canonicalPath: authority.canonicalPath,
    project: authority.project,
  });
}

export function createProductionProjectOperationHandlers(implementations) {
  const handlers = {};
  for (const type of PROJECT_OPERATION_TYPES) {
    const [family, action] = OPERATION_METHOD[type];
    const implementation = implementations?.[family]?.[action];
    if (typeof implementation !== 'function') {
      const error = new Error(`Missing production project operation adapter: ${type}`);
      error.code = 'project_operation_handlers_incomplete';
      error.operationType = type;
      throw error;
    }
    handlers[type] = async ({ payload, authority, envelope }) => {
      assertPayload(type, payload);
      return implementation({
        payload: structuredClone(payload),
        authority: localAuthorityInput(authority),
        requestId: envelope.requestId,
        idempotencyId: envelope.idempotencyId,
        operationType: type,
      });
    };
  }
  return Object.freeze(handlers);
}

export function productionProjectOperationPayloadFields() {
  return PAYLOAD_FIELDS;
}
