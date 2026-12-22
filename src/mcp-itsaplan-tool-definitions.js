// Core definition for the bundled orbit-itsaplan plugin's single agent tool. It stays
// discoverable even when the private plugin is unpaired, like the Triage tools.
// Agents file itsaplan cards through itsaplan's own MCP server, never through Orbit.
const project = { type: 'string', description: 'Registered Orbit project slug.' };
export const ITSAPLAN_MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_itsaplan_status',
    description: 'Read itsaplan pairing, mapped projects and states, linked cards, and the last poll and write-back results. Read-only; never returns credentials.',
    inputSchema: { type: 'object', properties: { project }, required: [], additionalProperties: false },
  },
]);
export const ITSAPLAN_MCP_TOOL_NAMES = new Set(ITSAPLAN_MCP_TOOL_DEFINITIONS.map(tool => tool.name));

// A project agent only ever sees the mappings of the project it is bound to.
export function scopeItsaplanArgs(args, authorization) {
  if (!['project-agent', 'self-referential-read-only'].includes(authorization?.authority)) return args || {};
  const boundProject = authorization.requestedProject;
  if (!boundProject || args?.project && args.project !== boundProject) throw new Error('itsaplan project scope mismatch.');
  return { ...args, project: boundProject };
}
