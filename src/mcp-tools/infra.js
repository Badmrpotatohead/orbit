import { createHmac, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pendingApprovalPayload } from '../destructive-op-gate.js';
import { projectAgentScopeMismatch } from '../mcp-project-auth.js';
import { registerServerConfigEntry, unregisterServerConfigEntry } from '../server-config.js';
import {
  augmentServerStatus,
  getServerLogs,
  getServerStatuses,
  startServer as defaultStartManagedServer,
  stopServer as stopManagedServer,
} from '../servers.js';

export const INFRA_TOOL_NAMES = Object.freeze([
  'orbit_server_status',
  'orbit_server_register',
  'orbit_server_unregister',
  'orbit_server_start',
  'orbit_server_stop',
  'orbit_server_logs',
]);

// #8522 — tools that change or run a project's managed servers. A
// project-scoped session may use them only for its own project.
const PROJECT_SCOPED_INFRA_TOOLS = new Set([
  'orbit_server_register',
  'orbit_server_unregister',
  'orbit_server_start',
  'orbit_server_stop',
]);

// The only fields an MCP caller may store. Anything else (for example a
// detector provenance claim) is the detector's or dashboard's to write.
const REGISTER_INPUT_FIELDS = ['name', 'command', 'startCommand', 'commandSpec', 'cwd', 'port', 'env', 'autostart', 'disabled'];

const jsonReply = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

function envKeyNames(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return [];
  return Object.keys(env).sort();
}

// What the card shows for a typed CommandSpec: what runs and where, plus the
// environment's key names. Never a value.
function describeCommandSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const environment = spec.environment && typeof spec.environment === 'object' ? spec.environment : {};
  return {
    mode: spec.mode ?? null,
    executable: spec.executable ?? spec.shell?.executable ?? null,
    args: Array.isArray(spec.args) ? spec.args.map(String) : [],
    command: typeof spec.command === 'string' ? spec.command : null,
    cwd: spec.cwd ?? null,
    envKeys: envKeyNames(environment.set),
    envUnset: Array.isArray(environment.unset) ? environment.unset.map(String) : [],
  };
}

// Env values are not on the card, but a keyed digest of them is in the card's
// details so two requests that differ only by an env value never share one
// card. The key lives only in this process, so the digest (which the gate also
// logs) cannot be used to guess a short value.
const ENV_DIGEST_KEY = randomBytes(32);
function envValueDigest(input) {
  const values = { env: input.env ?? null, specEnv: input.commandSpec?.environment ?? null };
  return createHmac('sha256', ENV_DIGEST_KEY).update(JSON.stringify(values)).digest('hex').slice(0, 16);
}

export function createInfraToolCategory({
  config,
  broadcastDeployEvent,
  requestOperatorApprovalFn = null,
  isInternalSessionFn = () => false,
  // Injected only by tests, so a start can be observed without a process.
  startManagedServer = defaultStartManagedServer,
} = {}) {
  const resolveProject = (slug) => {
    if (!slug) return { error: '"project" parameter is required.' };
    const project = config.projects[slug];
    if (!project) return { error: `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}` };
    return { project };
  };
  return {
    category: 'infra',
    toolNames: INFRA_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (PROJECT_SCOPED_INFRA_TOOLS.has(name)) {
        const mismatch = projectAgentScopeMismatch(context.options?.authorization, args.project);
        if (mismatch) return jsonReply(mismatch, true);
      }

      // ── orbit_server_status ──
      if (name === 'orbit_server_status') {
        const statuses = getServerStatuses(args.project || null);
        // Augment with configured-but-not-started servers
        if (args.project) {
          const { project, error } = resolveProject(args.project);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
          for (const sc of (project.servers || [])) {
            if (!statuses.find(s => s.name === sc.name)) {
              statuses.push(augmentServerStatus({ slug: args.project, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, uptime: null, command: sc.command }));
            }
          }
        } else {
          for (const [slug, project] of Object.entries(config.projects)) {
            for (const sc of (project.servers || [])) {
              if (!statuses.find(s => s.slug === slug && s.name === sc.name)) {
                statuses.push(augmentServerStatus({ slug, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, uptime: null, command: sc.command }));
              }
            }
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(statuses, null, 2) }] };
      }

      // ── orbit_server_register ──
      // #8522 — orbit_server_start runs a stored command on this host with no
      // card of its own, so storing one (new or overwrite) is what needs the
      // operator. Nothing is written until the card is approved.
      if (name === 'orbit_server_register') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const input = {};
        for (const field of REGISTER_INPUT_FIELDS) {
          if (args[field] !== undefined) input[field] = args[field];
        }
        const overwrite = args.overwrite === true;
        // Refuse what the store would refuse anyway, before asking anyone.
        const serverName = String(input.name || '').trim();
        if (!serverName) return { content: [{ type: 'text', text: 'name is required' }], isError: true };
        if (!input.commandSpec && !String(input.command || input.startCommand || '').trim()) {
          return { content: [{ type: 'text', text: 'command or commandSpec is required' }], isError: true };
        }
        const existing = (project.servers || []).some(server => server?.name === serverName);
        if (existing && !overwrite) {
          return { content: [{ type: 'text', text: `Server '${serverName}' is already registered in project '${args.project}'. Pass overwrite:true to replace it.` }], isError: true };
        }
        const runRegister = () => registerServerConfigEntry(args.project, input, {
          liveConfig: config,
          writer: 'mcp-server',
          overwrite,
          emit: broadcastDeployEvent,
        });
        const mcpSessionId = context.mcpSessionId || 'local';
        let gate = null;
        if (!isInternalSessionFn(mcpSessionId)) {
          if (typeof requestOperatorApprovalFn !== 'function') {
            return jsonReply({ error: 'operator_approval_required', message: 'Registering a dev server needs operator approval, which is unavailable here. Nothing was stored.' }, true);
          }
          const command = input.command ?? input.startCommand ?? null;
          gate = await requestOperatorApprovalFn({
            operation: 'server_register',
            description: `${existing ? 'Replace' : 'Register'} dev server '${serverName}' in ${args.project}: ${command ?? '(typed command spec)'}`,
            details: {
              project: args.project,
              name: serverName,
              command,
              commandSpec: describeCommandSpec(input.commandSpec),
              workingDirectory: resolve(project.path || '.', typeof input.cwd === 'string' && input.cwd ? input.cwd : '.'),
              envKeys: envKeyNames(input.env),
              envDigest: envValueDigest(input),
              port: input.port ?? null,
              autostart: input.autostart === true,
              overwrite,
              replacesExisting: existing,
            },
            source: { mcpSessionId, project: args.project, callerName: name },
            onApproved: runRegister,
          });
          if (gate.pending) return { content: [{ type: 'text', text: JSON.stringify(pendingApprovalPayload(gate), null, 2) }] };
          if (!gate.approved) {
            return jsonReply({
              error: 'destructive_op_rejected',
              message: `Dev server registration was not approved (${gate.reason || 'not_approved'}). Nothing was stored.`,
              reason: gate.reason || 'not_approved',
            }, true);
          }
        }
        try {
          let result;
          if (!gate || !gate.executed) result = runRegister();
          else if (gate.error) throw gate.error;
          else result = gate.result;
          return jsonReply(result);
        } catch (err) {
          return { content: [{ type: 'text', text: err.message }], isError: true };
        }
      }

      // ── orbit_server_unregister ──
      if (name === 'orbit_server_unregister') {
        try {
          const result = unregisterServerConfigEntry(args.project, args.name, {
            liveConfig: config,
            emit: broadcastDeployEvent,
          });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: err.message }], isError: true };
        }
      }

      // ── orbit_server_start ──
      if (name === 'orbit_server_start') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const servers = project.servers || [];
        if (servers.length === 0) {
          return { content: [{ type: 'text', text: `Project '${args.project}' has no servers configured.` }], isError: true };
        }
        const targets = args.server
          ? servers.filter(s => s.name === args.server)
          : servers;
        if (args.server && targets.length === 0) {
          return { content: [{ type: 'text', text: `Server '${args.server}' not found. Available: ${servers.map(s => s.name).join(', ')}` }], isError: true };
        }
        // #8522 — only the project and server name come from the caller; the
        // command, cwd and env are exactly what the stored entry holds.
        const results = await Promise.all(targets.map(sc => startManagedServer(args.project, sc.name, { ...sc, _projectPath: project.path })));
        return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
      }

      // ── orbit_server_stop ──
      if (name === 'orbit_server_stop') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const servers = project.servers || [];
        if (args.server) {
          const result = stopManagedServer(args.project, args.server);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        // Stop all running servers for this project
        const running = getServerStatuses(args.project);
        const results = running.filter(s => s.status === 'running').map(s => stopManagedServer(args.project, s.name));
        return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
      }

      // ── orbit_server_logs ──
      if (name === 'orbit_server_logs') {
        if (!args.server) return { content: [{ type: 'text', text: '"server" parameter is required.' }], isError: true };
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const lines = typeof args.lines === 'number' ? args.lines : 50;
        const tail = getServerLogs(args.project, args.server, lines);
        return { content: [{ type: 'text', text: tail.join('\n') }] };
      }


      return undefined;
    },
  };
}
