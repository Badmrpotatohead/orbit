// Opt-in tool packs (#8616).
//
// DanceOS, Reach, itsaplan, Discord and Godot are narrow integrations most
// projects never use, yet their schemas rode in every client's tools/list.
// A pack is a named group of those tools that is OFF by default and turned on
// per project (project setting `toolPacks.<id>` = true).
//
// A pack only controls what is LISTED. Every pack tool stays dispatchable by
// name, so orbit_list_tools / orbit_call reach all of them with the pack off —
// nothing is removed or broken. A project that turns a pack on sees its tools
// directly, including inside the compact project-agent profile.

import { DANCEOS_TOOL_NAMES } from './danceos.js';

const DANCEOS_NAMES = new Set(DANCEOS_TOOL_NAMES);

export const TOOL_PACKS = Object.freeze([
  Object.freeze({
    id: 'danceos',
    label: 'DanceOS',
    description: 'Contacts, campaigns, sequences and inbox for DanceOS. Also needs a DanceOS key in the vault.',
    owns: (name) => DANCEOS_NAMES.has(name),
  }),
  Object.freeze({
    id: 'reach',
    label: 'Reach',
    description: 'Reach email sequences, enrollments, signup wiring and stats. Also needs Reach connected.',
    owns: (name) => name.startsWith('reach_'),
  }),
  Object.freeze({
    id: 'itsaplan',
    label: 'itsaplan',
    description: 'itsaplan status and panel tools.',
    owns: (name) => name.startsWith('orbit_itsaplan_'),
  }),
  Object.freeze({
    id: 'discord',
    label: 'Discord',
    description: 'Read, send, digest and permission tools for Discord, plus the Discord notifier.',
    owns: (name) => name.startsWith('discord_') || name === 'orbit_discord_notify',
  }),
  Object.freeze({
    id: 'godot',
    label: 'Godot',
    description: 'List, run, stop and edit Godot projects and scenes.',
    owns: (name) => name.startsWith('orbit_godot_'),
  }),
]);

export const TOOL_PACK_IDS = Object.freeze(TOOL_PACKS.map((pack) => pack.id));
export const TOOL_PACK_SETTING_PREFIX = 'toolPacks.';

export const toolPackSettingKey = (id) => `${TOOL_PACK_SETTING_PREFIX}${id}`;

/** The pack that owns `name`, or null for a tool that belongs to no pack. */
export function packForTool(name) {
  const bare = String(name || '');
  return TOOL_PACKS.find((pack) => pack.owns(bare))?.id || null;
}

/** Pack ids a project has turned on (project.settings['toolPacks.<id>'] === true). */
export function enabledPacksForProject(project) {
  const settings = project?.settings;
  if (!settings || typeof settings !== 'object') return [];
  return TOOL_PACK_IDS.filter((id) => settings[toolPackSettingKey(id)] === true);
}

/**
 * Pack ids on for a session. A project-scoped session uses its own project; a
 * session with no project (an operator's chat client) sees a pack when any
 * project turned it on, so a pack someone enabled is never invisible.
 */
export function enabledPacksForSession(projects, projectSlug) {
  const slug = String(projectSlug || '').trim();
  if (slug) return enabledPacksForProject(projects?.[slug]);
  const on = new Set();
  for (const project of Object.values(projects || {})) {
    for (const id of enabledPacksForProject(project)) on.add(id);
  }
  return TOOL_PACK_IDS.filter((id) => on.has(id));
}

/** Drop pack tools whose pack is not in `enabled`. Non-pack tools pass through. */
export function filterToolsByPacks(tools, enabled) {
  const on = new Set(enabled || []);
  return (tools || []).filter((tool) => {
    const pack = packForTool(tool?.name);
    return !pack || on.has(pack);
  });
}

/** The listed tools that belong to an enabled pack — direct tools for an agent. */
export function enabledPackTools(tools, enabled) {
  const on = new Set(enabled || []);
  return (tools || []).filter((tool) => {
    const pack = packForTool(tool?.name);
    return pack && on.has(pack);
  });
}

/** Validation for POST /projects/:slug/settings. null/'global' clears a key. */
export function validateToolPackSetting(key, value) {
  if (!String(key || '').startsWith(TOOL_PACK_SETTING_PREFIX)) return null;
  const id = String(key).slice(TOOL_PACK_SETTING_PREFIX.length);
  if (!TOOL_PACK_IDS.includes(id)) return `Unknown tool pack "${id}". Packs: ${TOOL_PACK_IDS.join(', ')}.`;
  if (value === null || value === undefined || value === 'global') return null;
  return typeof value === 'boolean' ? null : `${key} must be true or false.`;
}
