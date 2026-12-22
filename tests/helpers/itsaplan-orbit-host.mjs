// Orbit side of the orbit-itsaplan tests: the REAL plugin API (createPluginAPI) and
// the REAL plugin queue service/projection (plugin-queue.js), over an in-memory
// queue table and vault. Rows land exactly as the host's pluginQueue path lands
// them: awaiting a human, marked requiresHumanReceipt, content built by
// buildPluginPromptContent. Tests drive later lifecycle states by hand.
import { createRequire } from 'node:module';
import { createPluginAPI } from '../../src/plugins/plugin-loader.js';
import { buildPluginPromptContent, createPluginQueueService, readPluginQueuedPrompt } from '../../src/plugins/plugin-queue.js';
const require = createRequire(import.meta.url);
export const manifest = require('../../defaults/plugins/orbit-itsaplan/manifest.json');

export function createOrbitHost({ projects = { book: { path: 'D:\\private\\book-repo', display_name: 'Book' } } } = {}) {
  const rows = new Map();
  const vault = new Map();
  const events = [];
  const logs = [];
  let nextRow = 1, nextNumber = 9100;
  const getById = id => rows.get(Number(id)) || null;
  const meta = row => JSON.parse(row.metadata);
  const service = createPluginQueueService({
    getById,
    findByExternalRef: (pluginId, ref) => [...rows.values()].find(row => meta(row).queuedByPlugin === pluginId && meta(row).pluginExternalRef === ref) || null,
    enqueue: async ({ pluginId, pluginName, project, title, body, externalRef, origin }) => {
      if (!projects[project]) throw new Error(`Project '${project}' is not registered in Orbit.`);
      const content = buildPluginPromptContent({ projectName: projects[project].display_name, pluginName, title, body, origin });
      const row = { id: nextRow++, project, prompt_number: String(nextNumber++), status: 'pending_approval', content,
        metadata: JSON.stringify({ queuedByPlugin: pluginId, requiresHumanReceipt: true, pluginExternalRef: externalRef }),
        report_summary: null, created_at: '2026-11-03 12:00:00' };
      rows.set(row.id, row);
      return { queued: true, id: row.id, promptNumber: row.prompt_number, status: row.status, project };
    },
  });
  const host = {
    config: { projects },
    queuePluginPrompt: service.queuePluginPrompt,
    findPluginQueuedPromptByExternalRef: service.findPluginQueuedPromptByExternalRef,
    getPluginQueuedPrompt: (pluginId, id) => readPluginQueuedPrompt(getById, String(pluginId), id),
    broadcastEvent: event => events.push(event),
  };
  const api = createPluginAPI('orbit-itsaplan', host, manifest, {
    readSecret: (service, scope) => vault.has(`${scope}|${service}`) ? vault.get(`${scope}|${service}`) : null,
    writeSecret: (service, value, _label, scope) => { vault.set(`${scope}|${service}`, value); return { ok: true }; },
  });
  const log = api.log;
  api.log = message => { logs.push(String(message)); log(message); };
  return { api, host, rows, vault, events, logs,
    setRow(id, fields) { Object.assign(rows.get(Number(id)), fields); } };
}

export function memoryStore() {
  let data = {};
  const writes = [];
  return { writes, data: () => data,
    load: async () => structuredClone(data),
    save: async value => { data = structuredClone(value); writes.push(JSON.stringify(value)); } };
}
