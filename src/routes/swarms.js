import { getSwarmRuntime, installSwarmRuntime } from '../swarm-runtime.js';
import { createWorkspaceDesktopProofVerifier } from '../workspace-desktop-proof.js';
import { readCanonicalNodeOwnership } from '../node-ownership.js';
import { getSecret } from '../vault.js';
import { launchAgentSessionInternal, endAgentSessionById } from './agent-sessions.js';
import { getLiveSession, deliverFirstMessage } from '../agent-sessions/session-runtime.js';
import { replayPendingNodeNotes } from '../relay-client.js';

export function mountSwarmRoutes({ app, requireLocalhost, runtime = null, verifyProof = null }) {
  const installed = runtime || installSwarmRuntime({
    launch: launchAgentSessionInternal,
    deliver: (id, text) => {
      const result = deliverFirstMessage(id, text);
      const live = getLiveSession(id);
      if (result.ok && live?.channelMode === 'pty') {
        const submitted = live.broker.submitStreamingFrame({ frameId: live.broker.mintStreamingFrame(), payload: '\r', kind: 'key' });
        if (submitted.outcome !== 'written') return { ok: false, reason: 'brief-submit-failed' };
      }
      return result;
    },
    end: endAgentSessionById,
    live: id => { const session = getLiveSession(id); return session && !session.endedAt; },
    publish: () => replayPendingNodeNotes(),
  });
  const verify = verifyProof || createWorkspaceDesktopProofVerifier({ readOwnership: readCanonicalNodeOwnership, readSecret: () => getSecret('oauth-jwt-secret') });
  const route = fn => async (req, res) => {
    try {
      const r = installed || getSwarmRuntime();
      if (!r) return res.status(503).json({ error: 'Sign in on this node before using swarms.' });
      return await fn(req, res, r);
    } catch (e) { return res.status(409).json({ error: e.message }); }
  };
  app.get('/api/swarms', requireLocalhost, route(async (_req, res, r) => res.json({ swarms: await Promise.all(r.service.list().map(s => r.service.view(s.id))) })));
  app.get('/api/swarms/:id', requireLocalhost, route(async (req, res, r) => res.json(await r.service.view(req.params.id))));
  app.post('/api/swarms/propose', requireLocalhost, route(async (req, res, r) => res.json(await r.service.view(r.service.propose(req.body).id))));
  for (const action of ['start', 'extend', 'stop']) {
    app.post(`/api/swarms/:id/${action}`, requireLocalhost, route(async (req, res, r) => {
      const path = `/api/swarms/${req.params.id}/${action}`;
      if (!verify(req.headers?.['x-orbit-swarm-proof'], { nodeId: readCanonicalNodeOwnership()?.nodeId, method: 'POST', path, body: req.body }, 'swarm-owner')) {
        return res.status(403).json({ error: 'Use the Orbit desktop native confirmation. Agent-supplied receipts are not accepted.' });
      }
      const result = action === 'start' ? await r.service.start(req.params.id, req.body?.digest)
        : action === 'extend' ? await r.service.extend(req.params.id, req.body?.guardrails, req.body?.digest)
          : await r.service.stop(req.params.id);
      return res.json(result);
    }));
  }
}
