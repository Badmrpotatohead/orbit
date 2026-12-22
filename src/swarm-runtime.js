import { randomUUID } from 'node:crypto';
import { SwarmStore } from './swarm-store.js';
import { createSwarmService } from './swarm-service.js';
import { createSwarmNode } from './swarm-node.js';
import { getNodeNoteStore } from './node-notes.js';
import { getSivantsNodeId } from './multi-node.js';
import { readCanonicalNodeOwnership } from './node-ownership.js';
import { forwardSessionRequest } from './agent-sessions/node-session-service.js';
import { NODE_LINK_REQUESTS } from './agent-sessions/node-link.js';
import { structuredModeSupportFor } from './agent-sessions/recorded-outcomes.js';

let runtime = null;
export function getSwarmRuntime() { return runtime; }
export function installSwarmRuntime({ launch, deliver, end, live, publish }) {
  const notes = getNodeNoteStore();
  const store = new SwarmStore(notes.db);
  const nodeId = String(getSivantsNodeId() || '').toLowerCase();
  const accountId = readCanonicalNodeOwnership()?.accountId;
  if (!nodeId || !accountId) return null;
  const sampling = new Set();
  let service;
  const node = createSwarmNode({ db: notes.db, notes, nodeId, accountId, end, live, deliver, publish,
    launch: async (m, s) => (await launch({ agentId: m.agentId, modelId: m.modelId, workspaceRoot: m.workspaceRoot,
      projectId: m.project, sessionName: `Swarm: ${m.role}`, profileKind: 'full_access',
      channelMode: structuredModeSupportFor(m.agentId).supported ? 'structured' : 'pty',
      confirmationReceiptId: `native-swarm:${s.id}` }, { swarm: { id: s.id, memberId: m.id } })).body,
    changed: id => {
      if (!service || sampling.has(id)) return;
      if (!store.get(id)) {
        const controller = node.get(id)?.runtime.controllerNodeId;
        if (controller && controller !== nodeId) {
          sampling.add(id);
          void forwardSessionRequest(NODE_LINK_REQUESTS.SWARM, { ownerNodeId: controller }, { action: 'notify', swarmId: id })
            .then(result => result?.status === 'completed' ? null : node.stop(id, 'controller unreachable'))
            .catch(() => node.stop(id, 'controller unreachable')).finally(() => sampling.delete(id));
        }
        return;
      }
      sampling.add(id); void service.sample(id).finally(() => sampling.delete(id));
    },
  });
  service = createSwarmService({ store, notes, localNodeId: nodeId, ops: {
    uuid: randomUUID,
    tokenCapability: m => ['claude', 'claude-code'].includes(m.agentId),
    command: async (owner, action, payload) => {
      if (owner === nodeId || owner === 'local') return node.command(action, payload);
      const result = await forwardSessionRequest(NODE_LINK_REQUESTS.SWARM, { ownerNodeId: owner }, { action, ...payload });
      if (result?.status !== 'completed') throw new Error(result?.error?.message || `Node ${owner} did not complete ${action}`);
      return result.data;
    },
    artifacts: s => {
      const rows = notes.db.prepare('SELECT body, evidence_json FROM node_notes WHERE thread_id=? ORDER BY created_at').all(s.threadId);
      const evidence = rows.flatMap(r => JSON.parse(r.evidence_json || '[]'));
      return { notesExchanged: rows.length, commits: evidence.filter(e => e.kind === 'commit'),
        pullRequests: [...new Set(rows.flatMap(r => r.body.match(/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/g) || []))],
        queuedPrompts: notes.db.prepare('SELECT queue_row_id FROM node_note_prompt_links WHERE thread_id=?').all(s.threadId).map(r => r.queue_row_id),
        evidenceScope: 'Artifacts linked in Bridge notes; unreported external work is not inferred.' };
    },
    summary: async s => {
      // Controller may not own a member; its roster is still registered for notes.
      node.systemNote(s, `Swarm summary\n${JSON.stringify(s.runtime.summary, null, 2)}`);
    },
  } });
  runtime = { service, node, store, nodeId,
    async tick() {
      for (const s of store.list()) {
        if (s.state === 'running') await service.sample(s.id);
        else if (s.state === 'stopping') await service.stop(s.id, s.runtime.stopReason);
      }
    },
    active: () => [...node.list(), ...store.list()].some(s => ['starting', 'running', 'stopping'].includes(s.state)),
  };
  // No automatic relaunch after restart. Durable authority stays stopped.
  void node.recover().then(async () => {
    for (const s of store.list()) if (['starting', 'running', 'stopping'].includes(s.state)) await service.stop(s.id, 'Orbit restarted');
  });
  return runtime;
}
