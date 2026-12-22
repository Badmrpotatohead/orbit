// Exercise the shipped main producer and server verifier, not lookalike callbacks.
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { parse } from 'acorn';
import { createWorkspaceDesktopProof, createWorkspaceDesktopProofVerifier } from '../../src/workspace-desktop-proof.js';
import approvalSubmission from '../../src/modules/approval-submission.cjs';

function callbacks(path, names) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const found = new Map();
  const visit = node => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Property' && names.includes(node.key.name) && /FunctionExpression/.test(node.value.type)) {
      if (found.has(node.key.name)) throw new Error('Ambiguous production callback: ' + node.key.name);
      found.set(node.key.name, source.slice(node.value.start, node.value.end));
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child?.type) visit(child);
    }
  };
  visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  for (const name of names) if (!found.has(name)) throw new Error('Missing production callback: ' + name);
  return found;
}
const producers = callbacks('../../electron/main.js', ['dispatchQueueActions', 'dispatchBypass', 'dispatchApproved']);
const verifier = callbacks('../../src/server.js', ['verifyNativeDispatchProof']).get('verifyNativeDispatchProof');

export function nativeApprovedTransport(fetchImpl) {
  return vm.runInNewContext('(' + producers.get('dispatchApproved') + ')', {
    approvalSubmission, AbortSignal, getServerPort: () => 4853,
    canonicalLocalOrigin: port => `http://127.0.0.1:${port}`,
    fetch: (url, init) => fetchImpl(new URL(url).pathname, init),
  });
}

export function nativeDispatchTransport({ deliver, mutateRequest = request => request, fetchImpl, port = 4853 } = {}) {
  const ownership = { nodeId: randomUUID(), accountId: randomUUID() };
  const secret = randomBytes(32).toString('hex');
  const readOwnership = () => ownership;
  const readSecret = () => secret;
  const verify = vm.runInNewContext('(' + verifier + ')', {
    readCanonicalNodeOwnership: readOwnership,
    verifyWorkspaceDesktopProof: createWorkspaceDesktopProofVerifier({ readOwnership, readSecret }),
  });
  const requests = [];
  const context = {
    canonicalLocalOrigin: port => `http://127.0.0.1:${port}`,
    getServerPort: () => port,
    readCanonicalNodeOwnership: readOwnership,
    getSecret: readSecret,
    createWorkspaceDesktopProof,
    fetch: fetchImpl || (async (url, options) => {
      const path = new URL(url).pathname;
      const request = mutateRequest({ method: options.method, path, originalUrl: path,
        headers: { ...options.headers }, body: JSON.parse(options.body),
        params: { ...(path.match(/^\/api\/queue\/(\d+)\/bypass$/) ? { id: path.split('/')[3] } : {}) } });
      requests.push(request);
      const accepted = deliver ? null : verify(request);
      const response = deliver ? await deliver(request) : {
        status: accepted ? 200 : 403,
        body: accepted ? { ok: true, launched: true } : { error: 'An exact Orbit desktop click is required.' },
      };
      return { ok: response.status === 200, status: response.status,
        json: async () => response.body };
    }),
  };
  return { verify, requests,
    sign: request => createWorkspaceDesktopProof({ ...request, nodeId: ownership.nodeId }, { readOwnership, readSecret, scope: 'native-dispatch' }),
    dispatchQueueActions: vm.runInNewContext('(' + producers.get('dispatchQueueActions') + ')', context),
    dispatchBypass: vm.runInNewContext('(' + producers.get('dispatchBypass') + ')', context),
  };
}
