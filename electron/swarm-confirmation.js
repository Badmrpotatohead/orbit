import { validateNativeApprovalSender } from './native-approval-confirmation.js';
import { validateSwarmLimits } from '../src/swarm-store.js';

const plain = value => String(value ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ');
export function createSwarmConfirmation({ getWindow, getOrigin, read, send, showMessageBox }) {
  const pending = new Map();
  return async (event, payload) => {
    const window = getWindow();
    validateNativeApprovalSender(event, window, getOrigin());
    if (!payload || !['start', 'stop', 'extend'].includes(payload.action)
      || typeof payload.id !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.id)
      || Object.keys(payload).some(k => !['id', 'action', ...(payload.action === 'extend' ? ['guardrails'] : [])].includes(k))) throw new Error('Only swarm action identities may cross IPC');
    const key = `${payload.id}/${payload.action}`;
    if (pending.has(key)) return pending.get(key);
    const work = (async () => {
      const s = await read(`/api/swarms/${payload.id}`);
      const limits = payload.action === 'extend' ? validateSwarmLimits(payload.guardrails) : s.plan.guardrails;
      const body = { digest: s.digest, ...(payload.action === 'extend' ? { guardrails: limits } : {}) };
      if (payload.action !== 'stop') {
        const answer = await showMessageBox(window, {
          type: 'warning', title: 'Orbit native confirmation',
          message: payload.action === 'start' ? 'Start this swarm with Full Access?' : 'Extend this swarm’s limits?',
          detail: [plain(s.plan.goal), ...s.plan.members.map(m => `${plain(m.id)}: ${plain(m.agentId)} / ${plain(m.modelId)} · ${plain(m.nodeId)} · ${plain(m.project)} · ${plain(m.workspaceRoot)} · ${plain(m.role)}`),
            `Limits: ${JSON.stringify(limits)}`, `May queue: ${s.plan.queueMembers.join(', ') || 'nobody'}`,
            ...s.disclosures.map(d => `${plain(d.memberId)}: ${plain(d.text)}`), plain(s.spendDisclosure),
            'Each member can read and write files and run commands with your account access. No additional Orbit sessions are authorized.',
          ].join('\n'), buttons: ['Cancel', payload.action === 'start' ? 'Start swarm' : 'Extend limits'], defaultId: 0, cancelId: 0, noLink: true,
        });
        validateNativeApprovalSender(event, window, getOrigin(), false);
        if (answer.response !== 1) return { cancelled: true };
      }
      return send(`/api/swarms/${payload.id}/${payload.action}`, body);
    })().finally(() => pending.delete(key));
    pending.set(key, work); return work;
  };
}
