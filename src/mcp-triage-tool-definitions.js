// Core definitions remain discoverable even when the private plugin is unpaired.
const project = { type: 'string', description: 'Registered Orbit project slug.' };
export const TRIAGE_MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_triage_status',
    description: 'Read Triage pairing, workspace, project allowlist, inbox mappings and active app-key presence. Never returns credentials.',
    inputSchema: { type: 'object', properties: { project }, required: [], additionalProperties: false },
  },
  {
    name: 'orbit_triage_connect_project',
    description: 'Request operator approval in Orbit to connect a project to Triage. Shows the exact inbox, allowance and mapping plan, plus credential and Vercel steps in app-reports mode, before any mutation. Agents cannot self-approve.',
    inputSchema: { type: 'object', properties: {
      mode: { type: 'string', enum: ['app-reports', 'client'], description: 'Client mode connects an inbox and mapping without app credentials or Vercel changes. Defaults to app-reports.' },
      project, inboxName: { type: 'string', minLength: 1, maxLength: 200 },
      letter: { type: 'string', minLength: 1, maxLength: 4 }, description: { type: 'string', maxLength: 300 },
      vercelProject: { type: 'string', minLength: 1, maxLength: 100 },
      keyEnv: { type: 'string', maxLength: 100, pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
      secretEnv: { type: 'string', maxLength: 100, pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
      rotate: { type: 'boolean' },
    }, required: ['project', 'inboxName'], additionalProperties: false },
  },
  {
    name: 'orbit_triage_tickets',
    description: 'Read the newest tickets in a project’s mapped Triage inbox: number, subject, stage, category and created time.',
    inputSchema: { type: 'object', properties: { project }, required: ['project'], additionalProperties: false },
  },
]);
export const TRIAGE_MCP_TOOL_NAMES = new Set(TRIAGE_MCP_TOOL_DEFINITIONS.map(tool => tool.name));

export function scopeTriageArgs(args, authorization) {
  if (!['project-agent', 'self-referential-read-only'].includes(authorization?.authority)) return args;
  const boundProject = authorization.requestedProject;
  if (!boundProject || args.project && args.project !== boundProject) throw new Error('Triage project scope mismatch.');
  return { ...args, project: boundProject };
}
