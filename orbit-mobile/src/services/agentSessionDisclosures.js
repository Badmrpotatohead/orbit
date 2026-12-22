// What the paired-phone "New chat" sheet must show before "Agree and start".
//
// The desktop owns this copy: GET /api/mobile/agent-sessions/setup returns it as
// access.disclosures (Full Access lines, then LAUNCH_VENDOR_POLICY_DISCLOSURES from
// src/agent-sessions/recorded-outcomes.js). The PWA deploys separately from the desktop,
// so a desktop that predates #8063 returns no list while still launching with Full
// Access. This fallback keeps the lines on screen in that case. It mirrors the desktop
// renderer fallback (_APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK in src/dashboard.html),
// and tests/agent-sessions-mobile-launch-disclosures-8063.test.mjs pins the two copies
// to the server lines.
export const MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK = Object.freeze([
  'This agent and its commands can read, create, modify, move, or delete any data the OS account can access.',
  'It can use network, localhost, IPC, processes, Docker, services, developer credentials, Git credentials, cloud CLIs, user tools, plugins, connectors, and MCP servers available in this environment.',
  'It can create side effects outside the selected project.',
  'It can start processes or services that may outlive the visible turn or Session.',
  'It can expose content to additional processors chosen through those tools.',
  'It can make changes Orbit cannot automatically review, reverse, or delete.',
  'Full Access may expose normal OS clipboard authority to child programs.',
  'Billing follows the official CLI/vendor billing source known from the approved launch configuration; user-enabled tools may have separate billing Orbit cannot enumerate.',
  "The Session signs in with your own account for the agent's vendor. That vendor (Anthropic, for Claude Code) has not confirmed in writing that running its official CLI inside Orbit is permitted.",
  "Starting a Session may disconnect other sessions of the same agent that use the vendor's remote features, such as Claude Code Remote Control.",
]);

/** The desktop's list when it sent a usable one, otherwise the fallback. */
export function mobileAgentSessionDisclosures(setup) {
  const lines = setup?.access?.disclosures;
  if (!Array.isArray(lines)) return MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK;
  const usable = lines.filter((line) => typeof line === 'string' && line.trim());
  return usable.length > 0 ? usable : MOBILE_AGENT_SESSION_DISCLOSURE_FALLBACK;
}
