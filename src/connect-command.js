// `orbit connect` — point the coding agents on this computer at the local
// Orbit server. It reuses the writer that the desktop app runs after sign-in
// (#6504), so a signed-in install and a no-account install end up with the
// same entries. Nothing here needs a Sivants session: the bearer is a local
// Orbit token minted into this computer's Orbit config.
import { planLocalMcpAutoConfig, syncLocalMcpAutoConfig } from './local-mcp-auto-config.js';

const CLIENTS = [
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['gemini', 'Gemini'],
];

const FAILURE_MESSAGES = {
  'endpoint-unavailable': 'Orbit could not work out its own address. Check the port in the Orbit config.',
  'credential-unavailable': 'Orbit could not create a local access token. Run `orbit init` if this computer has no Orbit config yet.',
  'mcp-unauthenticated': 'The running Orbit server rejected the local access token. Restart Orbit and run `orbit connect` again.',
};

function describeClient(label, result) {
  if (!result) return null;
  if (result.conflict) return `- ${label}: left your own "orbit" entry untouched`;
  if (result.reason === 'gemini-config-missing') return `- ${label}: not found on this computer, skipped`;
  if (result.ok && result.changed) return `✓ ${label}: connected (${result.configPath})`;
  if (result.ok) return `✓ ${label}: already connected`;
  return `✗ ${label}: not updated (${result.reason || 'unknown'})`;
}

/**
 * Turn a syncLocalMcpAutoConfig result into the lines the CLI prints.
 * Never includes credential material: results carry paths and reasons only.
 */
export function formatConnectReport(sync, { serverRunning = true } = {}) {
  const lines = [];
  const clientLines = CLIENTS
    .map(([key, label]) => describeClient(label, sync?.results?.[key]))
    .filter(Boolean);

  if (!sync?.ok && clientLines.length === 0) {
    lines.push(FAILURE_MESSAGES[sync?.reason] || `Nothing was connected (${sync?.reason || 'unknown'}).`);
    return lines;
  }

  if (sync?.endpoint) lines.push(`Orbit address: ${sync.endpoint}`);
  lines.push(...clientLines);
  if (!serverRunning) {
    lines.push('Orbit is not running. Start it, then restart your agent so it picks up the connection.');
  } else if (sync?.ok) {
    lines.push('Restart your agent, then ask it to list your Orbit projects.');
  }
  return lines;
}

const PLAN_VERBS = {
  add: 'would add the "{name}" entry to',
  update: 'would refresh the Orbit-managed "{name}" entry in',
  conflict: 'would leave your own "{name}" entry untouched in',
  skip: 'would skip (not found on this computer):',
  unreadable: 'could not read, so would not touch:',
};

/** Lines for `orbit connect --dry-run`. Paths and entry names only; never a token. */
export function formatConnectPlan(planned) {
  if (!planned?.ok) return [FAILURE_MESSAGES[planned?.reason] || `Nothing to connect (${planned?.reason || 'unknown'}).`];
  const lines = ['Dry run: nothing was written and no access token was created.', `Orbit address: ${planned.endpoint}`];
  for (const [key, label] of CLIENTS) {
    const item = planned.plan[key];
    if (!item) continue;
    lines.push(`- ${label}: ${PLAN_VERBS[item.action].replace('{name}', item.serverName)} ${item.configPath}`);
  }
  lines.push('Entries for any other server are never modified.');
  return lines;
}

export async function runConnect({
  port = null,
  dryRun = false,
  plan = planLocalMcpAutoConfig,
  serverRunning = true,
  includeGemini = true,
  sync = syncLocalMcpAutoConfig,
  syncOptions = {},
} = {}) {
  if (dryRun) {
    const planned = await plan({ orbitPort: port || null, includeGemini, ...syncOptions });
    return { ok: Boolean(planned?.ok), result: planned, lines: formatConnectPlan(planned) };
  }
  const result = await sync({
    orbitPort: port || null,
    includeGemini,
    // A stopped server cannot answer the bearer probe; the entries are still
    // correct and start working once Orbit is running.
    probe: serverRunning,
    ...syncOptions,
  });
  return {
    ok: Boolean(result?.ok),
    result,
    lines: formatConnectReport(result, { serverRunning }),
  };
}
