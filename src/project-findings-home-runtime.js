import { getProject, loadConfig, saveConfig } from './config.js';
import { getSivantsNodeId } from './multi-node.js';
import { getDb } from './queue.js';
import { requestFindingsRelayTool } from './relay-client.js';
import {
  FINDINGS_HOME_ATTENTION_KEY,
  FINDINGS_HOME_READ_TIMEOUT_MS,
  FINDINGS_HOME_SETTING_KEY,
  FINDINGS_HOME_WRITE_TIMEOUT_MS,
  FINDINGS_RELAY_FRAME_TYPE,
  createProjectFindingsNode,
  fetchFindingsInventory,
} from './project-findings-home.js';

function parseToolResult(response) {
  const item = response?.content?.find?.(entry => entry?.type === 'text');
  if (!item?.text) return response;
  try { return JSON.parse(item.text); } catch { return response; }
}

function writeProjectFindingSetting(project, key, value) {
  const config = loadConfig();
  const entry = config.projects?.[project];
  if (!entry) return false;
  if (!entry.settings || typeof entry.settings !== 'object' || Array.isArray(entry.settings)) entry.settings = {};
  // Roster refresh can still record attention for every project. Historically
  // it also assigned every home on each update: 42 projects x 2 writes cost
  // ~3.5s of synchronous config work per roster update (CPU profile
  // 2026-09-22: _saveConfigUnlocked 3,450ms of a 4,066ms reconcile).
  // Writing an identical value remains a no-op.
  if (JSON.stringify(entry.settings[key] ?? null) === JSON.stringify(value ?? null)) return true;
  entry.settings[key] = value;
  saveConfig(config);
  return true;
}

export function projectFindingsHomeNodeId(project) {
  // Read through the persisted config instead of the process-level project
  // cache: home assignment can change during reconciliation or a confirmed
  // move and every subsequent operation must observe the flip immediately.
  const configured = loadConfig().projects?.[project]?.settings?.[FINDINGS_HOME_SETTING_KEY];
  return String(configured || getSivantsNodeId() || '').trim().toLowerCase() || null;
}

export function getProjectFindingsRuntimeNode(project) {
  const localNodeId = String(getSivantsNodeId() || '').trim().toLowerCase();
  const projectConfig = getProject(project);
  if (!localNodeId || !projectConfig) return null;
  return createProjectFindingsNode({
    db: getDb(),
    nodeId: localNodeId,
    project,
    projectId: projectConfig.id || null,
    getHomeNode: () => projectFindingsHomeNodeId(project),
    setHomeNode: homeNodeId => writeProjectFindingSetting(project, FINDINGS_HOME_SETTING_KEY, homeNodeId),
    setProjectId: projectId => {
      const config = loadConfig();
      if (!config.projects?.[project]) throw new Error(`Project '${project}' was not found.`);
      config.projects[project].id = projectId;
      saveConfig(config);
    },
    recordAttention: attention => writeProjectFindingSetting(project, FINDINGS_HOME_ATTENTION_KEY, attention),
    // Read fresh on every add so a runtime config change applies without
    // recreating this node.
    getConfig: () => loadConfig(),
    transport: {
      async request(targetNodeId, frame, { timeoutMs = FINDINGS_HOME_WRITE_TIMEOUT_MS } = {}) {
        const forwardedCredential = frame.forwardedCredential || {};
        const wireFrame = { ...frame };
        delete wireFrame.forwardedCredential;
        const response = await requestFindingsRelayTool(
          targetNodeId,
          'orbit_findings_home_internal',
          { project, frame: wireFrame },
          { timeoutMs, headers: forwardedCredential },
        );
        return parseToolResult(response);
      },
    },
  });
}

export async function linkProjectFindingsIdentity(project, targetNodeId, options = {}) {
  const node = getProjectFindingsRuntimeNode(project);
  if (!node) return { error: 'project_home_unavailable' };
  return node.linkIdentityAcrossNode(targetNodeId, options);
}

export async function replayAllProjectFindingsSpools() {
  const projects = Object.keys(loadConfig().projects || {});
  return Promise.all(projects.map(async project => {
    const node = getProjectFindingsRuntimeNode(project);
    if (!node || node.homeNodeId() === node.nodeId) return { project, acknowledged: 0 };
    try { return { project, ...(await node.replaySpool()) }; }
    catch (error) { return { project, acknowledged: 0, error: error?.message || String(error) }; }
  }));
}

function rosterNodeId(node) {
  return String(node?.nodeId || node?.node_id || '').trim().toLowerCase();
}

async function remoteInternal(targetNodeId, project, frame, timeoutMs = FINDINGS_HOME_WRITE_TIMEOUT_MS) {
  const send = async values => {
    const response = await requestFindingsRelayTool(targetNodeId, 'orbit_findings_home_internal', {
      project, frame: { type: FINDINGS_RELAY_FRAME_TYPE, project, ...values },
    }, { timeoutMs });
    const parsed = parseToolResult(response);
    if (parsed?.error) throw Object.assign(new Error(parsed.message || parsed.reason || parsed.error), { code: parsed.error });
    return parsed;
  };
  if (frame.operation === 'inventory') {
    const inventory = await fetchFindingsInventory(index => send({ ...frame, index }));
    if (inventory?.error) throw Object.assign(new Error(inventory.error), { code: inventory.error });
    return inventory;
  }
  return send(frame);
}

/** Roster refresh can diagnose a split, but only an operator link may move rows or writer authority. */
export async function reconcileProjectFindingsHomes(roster = [], {
  readConfig = loadConfig,
  getNode = getProjectFindingsRuntimeNode,
  inventoryPeer = remoteInternal,
  localNodeId = getSivantsNodeId(),
} = {}) {
  localNodeId = String(localNodeId || '').trim().toLowerCase();
  if (!localNodeId) return [];
  const remoteNodeIds = [...new Set((Array.isArray(roster) ? roster : [])
    .filter(node => node?.online !== false)
    .map(rosterNodeId)
    .filter(nodeId => nodeId && nodeId !== localNodeId))].sort();
  const outcomes = [];
  for (const project of Object.keys(readConfig().projects || {}).sort()) {
    const local = getNode(project);
    if (!local) continue;
    const inventories = [{ nodeId: localNodeId, projectId: local.projectId, count: local.exportSnapshot().length }];
    const peerErrors = [];
    for (const nodeId of remoteNodeIds) {
      try {
        const inventory = await inventoryPeer(nodeId, project, { operation: 'inventory', projectId: local.projectId }, FINDINGS_HOME_READ_TIMEOUT_MS);
        if (inventory?.error) throw Object.assign(new Error(inventory.reason || inventory.error), { code: inventory.error });
        if (inventory?.projectId !== local.projectId) throw Object.assign(new Error('project_identity_mismatch'), { code: 'project_identity_mismatch' });
        inventories.push({ nodeId, projectId: inventory.projectId, count: inventory.count });
      } catch (error) {
        peerErrors.push({ nodeId, error: error?.code || error?.message || String(error) });
      }
    }
    const persistedProject = readConfig().projects?.[project];
    const persistedHome = String(persistedProject?.settings?.[FINDINGS_HOME_SETTING_KEY] || '').trim().toLowerCase();
    const priorAttention = persistedProject?.settings?.[FINDINGS_HOME_ATTENTION_KEY];
    const rosterIds = [localNodeId, ...remoteNodeIds].sort();
    const covered = rosterIds.every(nodeId => priorAttention?.roster?.includes(nodeId));
    if (peerErrors.length === 0 && covered && persistedHome && rosterIds.includes(persistedHome)
        && priorAttention?.assignmentComplete === true) {
      outcomes.push({ project, homeNodeId: persistedHome, assignmentComplete: true });
      continue;
    }
    const attention = {
      homeNode: persistedHome || localNodeId,
      counts: inventories.map(({ nodeId, count }) => ({ nodeId, count })),
      roster: rosterIds,
      peerErrors,
      assignmentComplete: false,
      message: peerErrors.length
        ? `Wiki home inventory incomplete: ${peerErrors.map(({ nodeId, error }) => `${nodeId}: ${error}`).join('; ')}.`
        : 'Wiki home assignment awaits an operator-initiated link and merge.',
    };
    local.recordAttention(attention);
    outcomes.push({ project, homeNodeId: attention.homeNode, assignmentComplete: false, peerErrors });
  }
  return outcomes;
}
