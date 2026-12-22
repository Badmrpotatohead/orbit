import { bindSwarmThread } from './swarm-store.js';
import { swarmBrief, swarmDeadline, swarmLimit } from './swarm-service.js';
import { bindNoteAgentWakeTarget } from './note-wake.js';
import { onSwarmUsage, sessionTokenTotal, registerSwarmSpendCheck } from './swarm-meter.js';
import { ensureSwarmNodeRunSchema } from './swarm-queue-authority.js';

// Each owner keeps its own durable copy and deadline. Losing the controller never
// turns a bounded run into an unattended, unbounded session.
export function createSwarmNode({ db, notes, nodeId, accountId, launch, deliver, end, live,
  publish = () => {}, changed = () => {}, now = Date.now }) {
  ensureSwarmNodeRunSchema(db);
  const timers = new Map();
  const inflight = new Map();
  const stopping = new Map();
  const get = id => { const row = db.prepare('SELECT data_json FROM orbit_swarm_node_runs WHERE id=?').get(id); return row ? JSON.parse(row.data_json) : null; };
  const list = () => db.prepare('SELECT data_json FROM orbit_swarm_node_runs').all().map(r => JSON.parse(r.data_json));
  const save = s => {
    db.prepare('INSERT INTO orbit_swarm_node_runs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json').run(s.id, JSON.stringify(s));
    bindSwarmThread(db, { ...s, deadline: swarmDeadline(s), state: ['running', 'starting'].includes(s.state) ? 'running' : s.state,
      members: s.runtime.members.filter(m => m.sessionId).map(m => ({ agentId: m.noteAgentId, sessionId: m.sessionId })) });
  };
  const arm = s => {
    clearTimeout(timers.get(s.id));
    if (!['running', 'starting'].includes(s.state)) return;
    const timer = setTimeout(() => { void stop(s.id, 'wall-clock limit'); }, Math.max(0, swarmDeadline(s) - now()));
    timer.unref?.(); timers.set(s.id, timer);
  };
  const localMembers = s => s.runtime.members.filter(m => m.nodeId === nodeId);
  function systemNote(s, body) {
    // Internal system notes bypass agent budgets and do not trigger wakes.
      const note = notes.createOutgoing({ thread_id: s.threadId, note_type: 'note', body }, {
        fromNodeId: nodeId, accountId, system: true, targetAddresses: s.runtime.members.map(m => `${m.nodeId}/${m.noteAgentId}`),
      });
      publish(note); return note;
  }
  function stop(id, reason) {
    if (stopping.has(id)) return stopping.get(id);
    const promise = stopRun(id, reason).finally(() => stopping.delete(id));
    stopping.set(id, promise); return promise;
  }
  async function stopRun(id, reason) {
    let s = get(id); if (!s) return { members: [] };
    s.state = 'stopping'; s.runtime.stopReason ||= reason; save(s); arm(s);
    if (!s.runtime.stopNoteSent) {
      try { systemNote(s, `swarm stopping: ${s.runtime.stopReason}`); s.runtime.stopNoteSent = true; } catch (e) { s.runtime.noteError = e.message; }
    }
    for (const member of localMembers(s)) {
      if (member.sessionId) member.tokens = sessionTokenTotal(member.sessionId) ?? member.tokens;
      if (!member.sessionId || member.state === 'ended') continue;
      try {
        const result = await end(member.sessionId, `swarm stopping: ${reason}`);
        if (result?.ok === false) throw new Error(result.reason || 'Session shutdown failed');
        member.state = 'ended';
      } catch (e) { member.state = 'shutdown-pending'; member.error = e.message; }
    }
    s.state = localMembers(s).some(m => m.state === 'shutdown-pending') ? 'stopping' : 'stopped'; save(s);
    changed(id); return { members: localMembers(s), stopReason: s.runtime.stopReason, unattributedSpendUsd: s.runtime.unattributedSpendUsd || 0 };
  }
  async function command(action, payload) {
    if (action === 'prepare') {
      const s = structuredClone(payload.swarm);
      if (get(s.id)) throw new Error('Swarm already prepared on this node');
      if (!localMembers(s).length) throw new Error('No approved members on this node');
      for (const m of s.runtime.members) notes.registerAgent({ agentId: m.noteAgentId, nodeId: m.nodeId, agentKind: m.agentId, label: m.role });
      save(s); arm(s); systemNote(s, `Approved swarm: ${s.plan.goal}`);
      return { ok: true };
    }
    const id = payload.swarmId || payload.swarm?.id;
    const s = get(id); if (!s) throw new Error('Swarm not prepared');
    if (action === 'stop') return stop(id, payload.reason);
    if (action === 'status') {
      for (const m of localMembers(s)) {
        if (m.sessionId) { m.tokens = sessionTokenTotal(m.sessionId) ?? m.tokens; if (m.state === 'running' && !live(m.sessionId)) m.state = 'ended'; }
      }
      save(s);
      return { members: localMembers(s), stopReason: s.runtime.stopReason, unattributedSpendUsd: s.runtime.unattributedSpendUsd || 0 };
    }
    if (!['starting', 'running'].includes(s.state) || now() >= swarmDeadline(s)) throw new Error('Swarm is no longer active');
    if (action === 'extend') {
      s.plan.guardrails = payload.swarm.plan.guardrails; save(s); arm(s); return { ok: true };
    }
    if (action !== 'launch') throw new Error('Unknown swarm node command');
    const m = localMembers(s).find(x => x.id === payload.memberId);
    if (!m || m.state !== 'pending' || inflight.has(`${id}/${m.id}`)) throw new Error('Member is not available to launch');
    inflight.set(`${id}/${m.id}`, true);
    try {
      const result = await launch(m, s);
      if (!result?.ok || !result.sessionId) throw new Error(result?.message || result?.reason || result?.error || 'Launch failed');
      const current = get(id);
      if (!['starting', 'running'].includes(current.state) || now() >= swarmDeadline(current)) {
        await end(result.sessionId, 'swarm stopped during launch'); throw new Error('Swarm stopped during launch');
      }
      const member = current.runtime.members.find(x => x.id === m.id);
      Object.assign(member, { state: 'running', sessionId: result.sessionId, tokens: null, spendUsd: 0 });
      current.state = 'running'; save(current);
      bindNoteAgentWakeTarget(notes, member.noteAgentId, { agentSessionId: member.sessionId });
      const delivered = await deliver(member.sessionId, swarmBrief(current, member));
      if (!delivered?.ok) { await end(member.sessionId, 'swarm brief delivery failed'); throw new Error(delivered?.reason || 'Brief delivery failed'); }
      return member;
    } catch (e) {
      const current = get(id); const member = current.runtime.members.find(x => x.id === m.id);
      member.state = 'failed'; member.error = e.message; save(current); return member;
    } finally { inflight.delete(`${id}/${m.id}`); }
  }
  const unsubscribe = onSwarmUsage(event => {
    for (const s of list().filter(x => ['starting', 'running'].includes(x.state))) {
      const member = localMembers(s).find(m => m.sessionId === event.sessionId);
      if (member && event.tokens != null) member.tokens = event.tokens;
      if (event.paidUsd) {
        if (member) member.spendUsd += event.paidUsd;
        else s.runtime.unattributedSpendUsd = (s.runtime.unattributedSpendUsd || 0) + event.paidUsd;
      }
      save(s);
      const limit = swarmLimit(s, now()); if (limit) void stop(s.id, limit);
      changed(s.id);
    }
  });
  const removeSpendCheck = registerSwarmSpendCheck(sessionId => {
    for (const s of list()) {
      const belongs = sessionId && localMembers(s).some(m => m.sessionId === sessionId);
      if (belongs && !['starting', 'running'].includes(s.state)) return 'This swarm has stopped.';
      if (['starting', 'running'].includes(s.state)
        && (now() >= swarmDeadline(s) || s.runtime.members.reduce((sum, m) => sum + (m.spendUsd || 0), s.runtime.unattributedSpendUsd || 0) >= s.plan.guardrails.spendUsd)) return 'The swarm paid-spend or wall-clock limit has been reached.';
    }
    return null;
  });
  return { command, get, list, stop, systemNote,
    canLaunch(identity) {
      const s = identity?.id && get(identity.id);
      return Boolean(s && ['starting', 'running'].includes(s.state) && now() < swarmDeadline(s)
        && localMembers(s).some(m => m.id === identity.memberId && m.state === 'pending')
        && inflight.has(`${s.id}/${identity.memberId}`));
    },
    async recover() { for (const s of list()) if (['starting', 'running', 'stopping'].includes(s.state)) await stop(s.id, 'Orbit restarted'); },
    dispose() { unsubscribe(); removeSpendCheck(); for (const timer of timers.values()) clearTimeout(timer); },
  };
}
