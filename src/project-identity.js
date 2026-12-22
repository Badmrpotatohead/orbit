import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PROJECT_ID_PATTERN = /^project_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(value) {
  return String(value ?? '').trim();
}

function projectIdFromUuid(value) {
  return `project_${value}`;
}

function deterministicUuid(seed) {
  const bytes = createHash('sha256').update(String(seed), 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isStableProjectId(value) {
  return PROJECT_ID_PATTERN.test(text(value));
}

export function freshProjectId() {
  return projectIdFromUuid(randomUUID());
}

export function resolveNodeInstallId({ orbitDataDir = null, config = null } = {}) {
  const configured = text(process.env.ORBIT_NODE_INSTALL_ID || process.env.ORBIT_INSTALL_ID
    || config?.nodeInstallId || config?.node_install_id || config?.nodeId);
  if (configured) return configured;
  const dataDir = text(orbitDataDir);
  if (dataDir) {
    const nodeIdPath = join(dataDir, 'node_id');
    if (existsSync(nodeIdPath)) {
      try {
        const nodeId = text(readFileSync(nodeIdPath, 'utf8'));
        if (nodeId) return nodeId;
      } catch { /* Fall through to the stable data-directory seed. */ }
    }
    return resolve(dataDir);
  }
  return 'orbit-node-install';
}

export function deterministicProjectId(slug, { nodeInstallId = 'orbit-node-install' } = {}) {
  return projectIdFromUuid(deterministicUuid(`${text(nodeInstallId)}\0${text(slug).toLowerCase()}`));
}

function retiredIds(config) {
  if (!Array.isArray(config.retiredProjectIds)) config.retiredProjectIds = [];
  return config.retiredProjectIds;
}

export function retireProjectId(config, projectId) {
  const id = text(projectId);
  if (!id) return false;
  const retired = retiredIds(config);
  if (retired.includes(id)) return false;
  retired.push(id);
  return true;
}

export function ensureProjectStableIds(config, { orbitDataDir = null, nodeInstallId = null } = {}) {
  if (!config || typeof config !== 'object') return false;
  if (!config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects)) config.projects = {};
  const installId = text(nodeInstallId) || resolveNodeInstallId({ orbitDataDir, config });
  const retired = new Set(retiredIds(config));
  const used = new Set();
  for (const project of Object.values(config.projects)) {
    if (project && typeof project === 'object' && text(project.id)) used.add(text(project.id));
  }
  let changed = false;
  for (const [slug, project] of Object.entries(config.projects)) {
    if (!project || typeof project !== 'object' || text(project.id)) continue;
    let id = deterministicProjectId(slug, { nodeInstallId: installId });
    if (retired.has(id) || used.has(id)) id = freshProjectId();
    project.id = id;
    used.add(id);
    changed = true;
  }
  return changed;
}

export function projectIdForSlug(projects, slug) {
  const project = projects?.[slug];
  const id = text(project?.id);
  return id || null;
}

// The enumerable registry key also names historical queue rows, number leases,
// completion facts and dependencies. Keep it fixed for the life of the ledger.
export function projectLedgerKey(config, value) {
  const slug = text(value);
  if (!slug) return null;
  const projects = config?.projects || {};
  if (Object.prototype.propertyIsEnumerable.call(projects, slug)) return slug;
  const id = Object.hasOwn(config?.projectSlugAliases || {}, slug) && config.projectSlugAliases[slug];
  return Object.keys(projects).find(key =>
    projects[key]?.currentSlug === slug || (id && projects[key]?.id === id)) || null;
}

export function matchingProjects(config, query) {
  const term = text(query).toLowerCase();
  if (!term) return config.projects;
  const alias = projectLedgerKey(config, term);
  const entries = Object.entries(config.projects);
  const exact = entries.filter(([key, project]) => key === alias
    || text(project.display_name).toLowerCase() === term);
  if (exact.length) return Object.fromEntries(exact);
  return Object.fromEntries(entries.filter(([key, project]) =>
    (project.currentSlug || key).toLowerCase().includes(term)
    || text(project.display_name).toLowerCase().includes(term)));
}

export function renameProjectRecord(config, oldSlug, newSlug, { displayName } = {}) {
  const source = projectLedgerKey(config, oldSlug);
  if (!source) throw Object.assign(new Error(`Project '${oldSlug}' was not found.`), { statusCode: 404 });
  const record = config.projects[source];
  const previous = record.currentSlug || source;
  const target = newSlug == null ? previous : text(newSlug).toLowerCase();
  if (target !== previous && !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(target)) {
    throw Object.assign(new Error('Use lowercase letters, numbers and internal hyphens for the slug.'), { statusCode: 400 });
  }
  const owner = projectLedgerKey(config, target);
  const reserved = Object.hasOwn(config.projectSlugAliases || {}, target);
  if ((owner && owner !== source) || (reserved && config.projectSlugAliases[target] !== record.id)
      || Object.hasOwn(Object.prototype, target)) throw Object.assign(new Error(`Project '${target}' already exists.`), { statusCode: 409 });
  if (displayName !== undefined && !text(displayName)) throw Object.assign(new Error('Enter a display name.'), { statusCode: 400 });
  ensureProjectStableIds(config);
  if (target !== previous) {
    config.projectSlugAliases ||= {};
    config.projectSlugAliases[previous] = record.id;
    config.projectSlugAliases[target] = record.id;
    record.currentSlug = target;
    // Preserve immediate dictionary lookup for callers holding this config.
    // JSON and registry enumeration continue to contain exactly one record.
    if (target !== source) Object.defineProperty(config.projects, target, {
      configurable: true, get: () => config.projects[source],
    });
  }
  record.display_name = displayName === undefined ? record.display_name || previous : text(displayName);
  return record;
}

export function cloneProjectRecord(config, sourceSlug, targetSlug, { displayName = undefined, path = undefined } = {}) {
  ensureProjectStableIds(config);
  const sourceKey = projectLedgerKey(config, sourceSlug);
  const source = sourceKey && config.projects[sourceKey];
  const target = text(targetSlug).toLowerCase();
  if (!source) throw new Error(`Project '${text(sourceSlug)}' was not found.`);
  if (!target || target in config.projects || Object.hasOwn(config.projectSlugAliases || {}, target)) throw new Error(`Project '${target}' already exists.`);
  const clone = structuredClone(source);
  delete clone.currentSlug;
  clone.id = freshProjectId();
  clone.settings = { ...clone.settings, dispatchWithoutHumanApproval: false };
  if (path !== undefined) clone.path = resolve(text(path));
  clone.display_name = displayName === undefined ? `${source.display_name || target} Copy` : text(displayName) || target;
  config.projects[target] = clone;
  if (Array.isArray(config.projectOrder) && !config.projectOrder.includes(target)) config.projectOrder.push(target);
  return clone;
}

export function linkProjectRecords(leftConfig, leftSlug, rightConfig, rightSlug, sharedId = null) {
  const left = leftConfig?.projects?.[projectLedgerKey(leftConfig, leftSlug)];
  const right = rightConfig?.projects?.[projectLedgerKey(rightConfig, rightSlug)];
  if (!left || !right) return { error: 'project_not_found' };
  const requested = text(sharedId);
  const leftId = text(left.id);
  const rightId = text(right.id);
  if (leftId && rightId && leftId === rightId && requested && leftId !== requested) {
    return { error: 'project_identity_already_linked', projectIds: [leftId] };
  }
  const id = requested || leftId || rightId || freshProjectId();
  for (const [config, previous] of [[leftConfig, leftId], [rightConfig, rightId]]) {
    for (const [alias, owner] of Object.entries(config.projectSlugAliases || {})) {
      if (previous && owner === previous) config.projectSlugAliases[alias] = id;
    }
  }
  left.id = id;
  right.id = id;
  return { linked: true, projectId: id, leftSlug: text(leftSlug), rightSlug: text(rightSlug) };
}

export function projectRecordsWithAliases(config) {
  const projects = { ...(config?.projects || {}) };
  for (const [slug, projectId] of Object.entries(config?.projectSlugAliases || {})) {
    if (!projects[slug] && text(projectId)) projects[slug] = { id: text(projectId) };
  }
  return projects;
}
