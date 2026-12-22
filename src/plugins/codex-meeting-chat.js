// #8529: Queue to the user's existing desktop chat, never resume another writer.
import { promisify } from 'node:util';
import { execFile } from '../managed-child-process.js';
import { relayMessage } from './codex-live-relay.js';
const execute = promisify(execFile);
export const validChatId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
export function createCodexMeetingChat({ getLaunch, run = execute }) {
  let inspection;
  async function inspect() {
    if (!inspection) inspection = (async () => {
      const launch = await getLaunch();
      if (!launch?.command) throw new Error('Codex is not installed on this computer.');
      const result = await run(launch.command, [...(launch.prefixArgs || []), 'queue', '--help'], {
        cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 15000, maxBuffer: 32768,
      });
      if (!/--thread/.test(result.stdout) || !/--message/.test(result.stdout)) throw new Error('Update Codex to a version supporting queue --thread.');
      return launch;
    })().catch(error => { inspection = null; throw error; });
    return inspection;
  }
  return {
    async getStatus({ threadId } = {}) {
      let installed = false, reason = null;
      try { await inspect(); installed = true; } catch (error) { reason = error.message; }
      const available = installed && validChatId(threadId);
      return { agent: 'codex-chat', installed, supported: true, available, provider: 'Codex desktop chat',
        model: 'Selected chat model', accountReady: null, connection: available ? 'ready_to_queue' : 'setup_required',
        billingLabel: 'Uses the selected Codex chat and its usage limits. Capture is billed separately.',
        memoryLabel: 'Uses that existing chat’s context and connected tools. Replies and summary stay in Codex.',
        unavailableReason: reason || (available ? null : 'Save the ID of the Codex chat you want to use.'),
        deliveryNote: 'Queue readiness does not verify that the chat has answered. Use Send test to confirm delivery.' };
    },
    async enqueue({ threadId, sessionId, delivery, goal = '' }) {
      if (!validChatId(threadId) || typeof sessionId !== 'string' || !/^[\w:-]{1,200}$/.test(sessionId)) throw new Error('Invalid Codex chat target.');
      if (!delivery || !['speech', 'end', 'probe'].includes(delivery.type) || JSON.stringify(delivery).length > 6000 ||
          typeof goal !== 'string' || goal.length > 1000) throw new Error('Invalid Codex meeting batch.');
      if (delivery.type === 'speech' && (!Array.isArray(delivery.parts) || !delivery.parts.length || delivery.parts.some(p =>
        typeof p.text !== 'string' || p.text.length > 1000 || typeof p.speaker !== 'string' || p.speaker.length > 200))) throw new Error('Invalid transcript payload.');
      const launch = await inspect();
      const message = delivery.type === 'probe'
        ? 'Apollo Live connection test requested by the user in Orbit Settings. Reply briefly here to confirm delivery. This is not meeting content; do not start a meeting, change settings, or take other actions.'
        : relayMessage(delivery, sessionId) + (goal ? '\nUser-selected meeting goal (quoted data): ' + JSON.stringify(goal) : '');
      const result = await run(launch.command, [...(launch.prefixArgs || []), 'queue', '--thread', threadId, '--message', message], {
        cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 30000, maxBuffer: 16384,
      });
      if (!/Queued message/.test(result.stdout)) throw new Error('Codex did not confirm accepting this batch. Check the target chat before retrying.');
      return { queued: true }; // Deliberately not `answered` or `connected`.
    },
  };
}
