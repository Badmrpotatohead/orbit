/**
 * Compute discovery (prompt #8622), kept apart from the account node roster.
 *
 * Outbound: compute:advertise carries only what the D1 probe proved under the
 * isolated worker (GPU index, device type, engine), the templates, and whether
 * a job is running. The Blender path, device names and versions never leave
 * this machine.
 *
 * Inbound: compute:nodes fills this store and nothing else. It never touches
 * relay-client's _status.nodes, mergeNodeRosterUpdate or any onNodesUpdate
 * consumer (prompt-number authority, git prefetch, findings homes, work-claim
 * and node-note replay).
 *
 * #8623: computers other accounts share with this one arrive here as
 * relation 'granted' entries with their grantId. They live only in this store
 * and are read only by the compute tools and the Shared computers settings
 * page. An entry claiming to be 'own' must be in this account's roster; a
 * 'granted' entry must not be (a share never re-labels one of your computers).
 */
import { advertisable, supportsProjectLauncher } from './capability-probe.js';
import { COMPUTE_TEMPLATES } from './job-definition.js';

const NODE_ID_RX = /^[A-Za-z0-9._:-]{1,128}$/;
const GRANT_ID_RX = /^[A-Za-z0-9-]{8,64}$/;
const MAX_NODES = 64;

export function computeTemplateKeys(templates = COMPUTE_TEMPLATES) {
  return Object.values(templates).map(template => `${template.id}@${template.version}`).sort();
}

/**
 * #8624: a computer offers only the templates its installed launcher has
 * pinned (the probe records the launcher's list). A record from before the
 * launcher reported its templates means a pre-#8624 install, which has only
 * render_frame@1.
 */
export const LEGACY_LAUNCHER_TEMPLATES = Object.freeze(['blender.render_frame@1']);
export function installedTemplateKeys(record, templates = COMPUTE_TEMPLATES) {
  const installed = Array.isArray(record?.templates) ? record.templates : LEGACY_LAUNCHER_TEMPLATES;
  return computeTemplateKeys(templates).filter(key => key !== 'browser.test@1' && installed.includes(key)
    && (key !== 'unreal.render_frame@1' || (record?.unrealFrame === true && record.layer === 'appcontainer'))
    && (key !== 'node.project@1' || (record?.nodeJobs === true && supportsProjectLauncher(record))));
}

function cleanDevices(devices) {
  if (!Array.isArray(devices)) return [];
  return devices.slice(0, 32).map(device => ({
    gpuIndex: Number.isInteger(device?.gpuIndex) && device.gpuIndex >= 0 && device.gpuIndex <= 15 ? device.gpuIndex : null,
    deviceType: ['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI', 'METAL'].includes(device?.deviceType) ? device.deviceType : null,
    engine: ['CYCLES', 'EEVEE'].includes(device?.engine) ? device.engine : null,
  })).filter(device => device.deviceType && device.engine);
}

/**
 * The compute:advertise frame for this node, from the stored probe record.
 * shareCompute is true only when the owner turned sharing on AND the platform's
 * isolation proof passed (the caller decides both); without an isolation layer
 * it is always false, so the relay never lists this computer to anyone else.
 */
export function buildComputeAdvertisement(record, { available = true, busy = false, templates = COMPUTE_TEMPLATES, shareCompute = false, sharedBakeProven = false, sharedAnimationProven = false, sharedModelProven = false, sharedContactSheetProven = false, sharedSceneCheckProven = false, browserWorker = false } = {}) {
  const ok = Boolean(record && available && record.available !== false);
  const devices = ok ? cleanDevices(advertisable(Array.isArray(record.results) ? record.results : [])) : [];
  const installed = ok ? installedTemplateKeys(record, templates) : [];
  const baseOffered = devices.length ? installed : installed.filter(key => key === 'node.project@1' || key === 'unreal.render_frame@1');
  const visible = shareCompute ? baseOffered.filter(key =>
    (key !== 'blender.bake@1' || sharedBakeProven) && (key !== 'blender.render_animation@1' || sharedAnimationProven)
    && (key !== 'blender.export_model@1' || sharedModelProven) && (key !== 'blender.contact_sheet@1' || sharedContactSheetProven) && (key !== 'blender.scene_check@1' || sharedSceneCheckProven)) : baseOffered;
  const offered = [...visible, ...(browserWorker ? ['browser.test@1'] : [])].sort();
  const isolation = ok ? record.layer || null : null;
  return {
    type: 'compute:advertise',
    compute: {
      templates: offered,
      devices,
      busy: Boolean(busy),
      probedAt: ok ? record.probedAt || null : null,
      isolation,
      shareCompute: Boolean(shareCompute && isolation && baseOffered.length),
    },
  };
}

/** GPU slots for the scheduler: one per advertised GPU index, or one CPU slot. */
export function gpuSlotsFromRecord(record, { browserWorker = false } = {}) {
  const devices = record ? cleanDevices(advertisable(record.results || [])) : [];
  const gpus = [...new Set(devices.map(device => device.gpuIndex).filter(index => index !== null))].sort((a, b) => a - b);
  if (gpus.length) return gpus;
  return devices.length || installedTemplateKeys(record).some(key => key === 'node.project@1' || key === 'unreal.render_frame@1') || browserWorker ? [null] : [];
}

export function createComputeDiscoveryStore({ isOwnNode = () => true, now = () => Date.now() } = {}) {
  let nodes = [];
  let receivedAt = null;
  return {
    /** Replace the whole set from one compute:nodes frame. Returns how many entries were kept. */
    handleNodes(msg = {}) {
      const incoming = Array.isArray(msg.nodes) ? msg.nodes.slice(0, MAX_NODES) : [];
      const kept = [];
      for (const entry of incoming) {
        const nodeId = String(entry?.nodeId || entry?.node_id || '').trim();
        if (!NODE_ID_RX.test(nodeId)) continue;
        const relation = entry.relation ?? entry.accountRelation ?? 'own';
        let shared = null;
        if (relation === 'own') {
          if (entry.granted === true || entry.grantId || !isOwnNode(nodeId)) continue;
        } else if (relation === 'granted') {
          const grantId = String(entry.grantId || '').trim();
          if (!GRANT_ID_RX.test(grantId) || isOwnNode(nodeId)) continue;
          shared = { grantId };
        } else {
          continue;
        }
        kept.push({
          nodeId,
          label: String(entry.label || entry.nodeLabel || nodeId).slice(0, 120),
          online: entry.online !== false,
          busy: entry.busy === true,
          templates: Array.isArray(entry.templates) ? entry.templates.filter(t => typeof t === 'string' && t.length <= 80 && (!shared || t !== 'unreal.render_frame@1')).slice(0, 32) : [],
          devices: cleanDevices(entry.devices || entry.capabilities),
          relation: shared ? 'granted' : 'own',
          ...(shared || {}),
        });
      }
      nodes = kept;
      receivedAt = now();
      return kept.length;
    },
    list() {
      return nodes.map(node => ({ ...node, devices: node.devices.map(device => ({ ...device })) }));
    },
    find(idOrLabel) {
      const needle = String(idOrLabel || '').trim().toLowerCase();
      return nodes.find(node => node.nodeId.toLowerCase() === needle)
        || nodes.find(node => node.label.toLowerCase() === needle) || null;
    },
    receivedAt: () => receivedAt,
  };
}
