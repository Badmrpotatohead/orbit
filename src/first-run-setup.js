// #8526 — First-run "set up your server" flow: the pure rules behind it.
//
// Shared by the read-only status route (src/routes/first-run-setup.js) and the
// desktop "Connect" handler in electron/main.js. Nothing here writes a file,
// mints a token or calls the network: it decides who sees the flow, and turns
// the existing config writer's result (syncLocalMcpAutoConfig) into rows the
// dashboard can show without ever carrying a credential.

export const FIRST_RUN_SETUP_SETTINGS_KEY = 'firstRunSetup';
export const FIRST_RUN_SETUP_STATUSES = Object.freeze(['started', 'finished', 'skipped']);

// The MCP server names the existing writer uses (src/local-mcp-auto-config.js).
// Repeated here as plain strings so the route and renderer payload never need
// to import the writer itself.
export const FIRST_RUN_SETUP_AGENTS = Object.freeze([
  Object.freeze({ key: 'claude', label: 'Claude Code', serverName: 'claude_ai_orbit' }),
  Object.freeze({ key: 'codex', label: 'Codex', serverName: 'orbit' }),
  Object.freeze({ key: 'gemini', label: 'Gemini', serverName: 'orbit' }),
]);

// Keep only the latest project-list evidence per supported agent in memory.
// Scorecard shape logging still stores no project-list contents on disk.
const projectListProofs = new Map();

export function rememberFirstRunProjectList({ clientName, tool, args, startedAt, result, outcome }) {
  if (tool !== 'orbit_list_projects' && !(tool === 'orbit_call' && args?.tool === 'orbit_list_projects')) return;
  const agent = FIRST_RUN_SETUP_AGENTS.find(({ key }) =>
    new RegExp(`(^|[^a-z0-9])${key}($|[^a-z0-9])`, 'i').test(clientName || ''));
  if (!agent) return;
  let projectName = null;
  if (outcome === 'ok') {
    try {
      const { projects } = JSON.parse(result.content.find((part) => part.type === 'text').text);
      const project = projects.find((row) => row?.display_name || row?.slug);
      if (project) projectName = scrubCredentialText(project.display_name || project.slug);
    } catch { return; }
    if (!projectName) return;
  }
  const proof = projectListProofs.get(agent.key) || {};
  const previous = proof[outcome === 'ok' ? 'success' : 'failure'];
  if (previous && previous.startedAt > startedAt) return;
  proof[outcome === 'ok' ? 'success' : 'failure'] = {
    startedAt, tool: 'orbit_list_projects', result: outcome, projectName,
  };
  projectListProofs.set(agent.key, proof);
}

export function readFirstRunProjectList(agent, since) {
  const proof = projectListProofs.get(agent);
  const { success, failure } = proof || {};
  const call = success?.startedAt >= since ? success : failure?.startedAt >= since ? failure : null;
  return call && { tool: call.tool, result: call.result, projectName: call.projectName };
}

function settingsRecord(config) {
  const record = config?.settings?.[FIRST_RUN_SETUP_SETTINGS_KEY];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return FIRST_RUN_SETUP_STATUSES.includes(record.status) ? record : null;
}

export function countRegisteredProjects(config) {
  return Object.values(config?.projects || {}).filter((project) => project && typeof project === 'object').length;
}

/**
 * Should the first-run setup flow open by itself?
 *
 * Only for a person whose first sign-in took the #8508 skip path ("First time
 * here", no guided onboarding), who has not finished or skipped the flow, and
 * who had no projects when it began. Anyone else — returning users, people who
 * ran the old guided onboarding, anyone with projects already — never sees it
 * automatically; they can still open it by hand.
 */
export function firstRunSetupDecision(config) {
  const record = settingsRecord(config);
  const projectCount = countRegisteredProjects(config);
  const base = { projectCount, status: record?.status || null };
  if (!config || typeof config !== 'object') return { ...base, show: false, reason: 'no-config' };
  if (record?.status === 'finished' || record?.status === 'skipped') {
    return { ...base, show: false, reason: `already-${record.status}` };
  }
  if (config.firstLaunchPath !== 'first_time' || config.firstLaunchCompleted !== true) {
    return { ...base, show: false, reason: 'not-first-sign-in' };
  }
  if (config.settings?.onboardingPath !== 'skipped') {
    // Guided onboarding users already went through the old first run.
    return { ...base, show: false, reason: 'guided-onboarding-user' };
  }
  if (projectCount > 0 && record?.status !== 'started') {
    return { ...base, show: false, reason: 'existing-projects' };
  }
  return { ...base, show: true, reason: record?.status === 'started' ? 'in-progress' : 'first-sign-in' };
}

const TOKEN_LIKE = /(?:bearer\s+\S+|tok_[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|\b[A-Fa-f0-9]{32,}\b)/gi;

/** Defence in depth: a displayed string can never carry something token-shaped. */
export function scrubCredentialText(value) {
  return String(value ?? '').replace(TOKEN_LIKE, '[hidden]');
}

const CONNECT_FAILURES = Object.freeze({
  'endpoint-unavailable': 'Orbit could not work out its own address. Check the port in Orbit settings, then try again.',
  'credential-unavailable': 'Orbit could not create a local access key for your agents. Restart Orbit and try again.',
  'mcp-unauthenticated': 'The Orbit server turned down the local access key. Restart Orbit and try again.',
});

function describeAgentResult(result) {
  if (!result) return { outcome: 'not-run', text: 'Not checked.' };
  if (result.conflict) return { outcome: 'left-alone', text: 'You already have your own Orbit entry here, so Orbit left it untouched.' };
  if (result.reason === 'gemini-config-missing') return { outcome: 'not-found', text: 'Not found on this computer, so nothing was written.' };
  if (result.ok && result.changed) return { outcome: 'connected', text: 'Orbit entry added.' };
  if (result.ok) return { outcome: 'already', text: 'Orbit entry already in place. Nothing needed changing.' };
  return { outcome: 'failed', text: `Not updated (${scrubCredentialText(result.reason || 'unknown reason')}).` };
}

/**
 * Turn a syncLocalMcpAutoConfig() result into display rows.
 * Whitelists fields: a writer result can carry the written entry (with its
 * Authorization header), so nothing is copied through except the config path,
 * the server name and a plain outcome.
 */
export function summarizeAgentConnect(sync) {
  const results = sync?.results && typeof sync.results === 'object' ? sync.results : {};
  const agents = FIRST_RUN_SETUP_AGENTS.map((agent) => {
    const result = results[agent.key];
    const { outcome, text } = describeAgentResult(result);
    const wrote = outcome === 'connected' || outcome === 'already';
    return {
      key: agent.key,
      label: agent.label,
      outcome,
      text,
      configPath: wrote && typeof result?.configPath === 'string' ? scrubCredentialText(result.configPath) : null,
      serverName: wrote ? agent.serverName : null,
    };
  });
  const anyRun = agents.some((agent) => agent.outcome !== 'not-run');
  return {
    ok: Boolean(sync?.ok),
    message: sync?.ok
      ? 'Restart your agent so it picks up the new connection.'
      : (CONNECT_FAILURES[sync?.reason] || (anyRun ? 'Some agents could not be connected.' : `Nothing was connected (${scrubCredentialText(sync?.reason || 'unknown reason')}).`)),
    agents,
  };
}

const SETUP_CHECK_IDS = Object.freeze(['config', 'server', 'mcp-token', 'mcp-endpoint', 'agent-connected', 'projects', 'project-paths']);

/**
 * Shape a collectSetupStatus() result for the dashboard. collectSetupStatus
 * never returns credential material; this still copies only named fields and
 * scrubs the text so a future check cannot leak one through this panel.
 */
export function firstRunSetupStatusPayload(status, config) {
  const checks = Array.isArray(status?.checks) ? status.checks : [];
  const pick = (item) => ({
    id: String(item.id || ''),
    label: scrubCredentialText(item.label),
    status: String(item.status || 'unknown'),
    detail: scrubCredentialText(item.detail),
    fix: item.fix ? scrubCredentialText(item.fix) : null,
  });
  const server = checks.filter((item) => SETUP_CHECK_IDS.includes(item.id)).map(pick);
  const agents = FIRST_RUN_SETUP_AGENTS.map((agent) => {
    const item = checks.find((entry) => entry.id === `harness-${agent.key}`) || null;
    return {
      key: agent.key,
      label: agent.label,
      status: item ? String(item.status || 'unknown') : 'unknown',
      installed: item ? (item.cliInstalled === null || item.cliInstalled === undefined ? null : item.cliInstalled === true) : null,
      connected: item?.connected === true,
      detail: item ? scrubCredentialText(item.detail) : 'Not checked.',
      configPath: item?.configPath ? scrubCredentialText(item.configPath) : null,
      serverName: agent.serverName,
    };
  });
  const projects = Object.entries(config?.projects || {})
    .filter(([, project]) => project && typeof project === 'object')
    .map(([slug, project]) => ({ slug, name: String(project.name || slug), path: project.path ? String(project.path) : null }));
  return {
    ok: Boolean(status?.ok),
    requiredMissing: Array.isArray(status?.requiredMissing) ? status.requiredMissing.map(String) : [],
    generatedAt: status?.generatedAt || null,
    server,
    agents,
    projects,
    decision: firstRunSetupDecision(config),
  };
}
