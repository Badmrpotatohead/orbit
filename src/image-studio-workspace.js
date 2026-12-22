import { randomUUID } from 'node:crypto';

// The existing embedded mode owns startup/navigation. This only acknowledges
// that handoff; it never starts another desktop process or selects an asset.
const pending = new Map();
export function acknowledgeImageStudioWorkspace({ requestId, ready } = {}) {
  const finish = pending.get(requestId);
  if (!finish || typeof ready !== 'boolean') return false;
  finish({ workspaceReady: ready, ...(ready ? {} : { reason: 'workspace-load-failed', next: 'Inspect the embedded IS loading error. No separate app was launched and no generation was attempted.' }) });
  return true;
}

export async function waitForImageStudioViewers(readViewers, { timeoutMs = 10_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await readViewers();
    if (result.isError) return result;
    const data = JSON.parse(result.content[0].text);
    if (!Array.isArray(data.clients)) throw new Error('Image Studio returned an invalid viewer list.');
    if (data.clients.length) return result;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  } while (Date.now() <= deadline);
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ workspaceReady: true, clients: [], reason: 'viewer-not-connected', next: 'The embedded workspace loaded but its MCP viewer has not connected. Recheck is_review_viewers; do not generate or guess a clientId.' }) }] };
}

export function openImageStudioWorkspace(broadcast, { timeoutMs = 30_000 } = {}) {
  if (typeof broadcast !== 'function') throw new Error('Orbit workspace event bridge is unavailable.');
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish({ workspaceReady: false, reason: 'workspace-not-acknowledged', next: 'The Orbit dashboard did not acknowledge opening IS. Check Orbit dashboard connection; do not generate or launch a separate app as a fallback.' }), timeoutMs);
    function finish(result) {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(result);
    }
    pending.set(requestId, finish);
    try {
      broadcast({ type: 'is-workspace-open', requestId });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(requestId);
      reject(error);
    }
  });
}
