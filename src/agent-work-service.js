// #8582 — process-wide access to the agent work queue for route modules.
// Orbit's server configures it at startup with its queue database. Until then
// (and if the store fails), record() still returns a ready-made prompt built
// from the same instruction and input, so a button always gives the person
// something to act on.

import { agentWorkKind } from './agent-work-kinds.js';
import {
  agentWorkReceipt, buildAgentWorkPrompt, latestAgentWorkResult, recordAgentWorkItem,
} from './agent-work-store.js';

function unsavedItem({ project, kind, target, input }) {
  return {
    id: 'unsaved',
    project: String(project || '').trim().toLowerCase() || 'unknown',
    kind,
    target: String(target || ''),
    status: 'unsaved',
    instruction: agentWorkKind(kind)?.instruction || '',
    input: input ?? {},
  };
}

export function createAgentWorkService({ getDb, log = () => {}, onRecorded = () => {} } = {}) {
  return {
    record(request = {}) {
      try {
        const record = recordAgentWorkItem(getDb(), request);
        log(`[agent-work] ${record.merged ? 'merged into' : 'recorded'} ${record.item.kind} #${record.item.id} project=${record.item.project} target=${record.item.target}`);
        try { onRecorded(record.item); } catch { /* notification is best-effort */ }
        return { ...record, stored: true, prompt: buildAgentWorkPrompt(record.item), receipt: agentWorkReceipt(record) };
      } catch (error) {
        log(`[agent-work] could not store ${request.kind} for ${request.project || '?'}: ${error?.message || error}`);
        const item = unsavedItem(request);
        return { item, merged: false, stored: false, prompt: buildAgentWorkPrompt(item), receipt: null };
      }
    },
    latestResult(request = {}) {
      try { return latestAgentWorkResult(getDb(), request); } catch { return null; }
    },
  };
}

const unconfigured = {
  record(request = {}) {
    const item = unsavedItem(request);
    return { item, merged: false, stored: false, prompt: buildAgentWorkPrompt(item), receipt: null };
  },
  latestResult() { return null; },
};

let configured = null;
export function configureAgentWorkService(service) { configured = service || null; return configured; }
export function getAgentWorkService() { return configured || unconfigured; }
