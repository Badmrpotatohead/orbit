// Compatibility entry point: all Codex writers share the same policy and self-test.
import { buildOrbitCodexEntry as buildEntry, syncCodexMcpConfig as syncConfig } from './codex-config.js';
import { resolveOrbitPort } from './orbit-port.js';

export function resolveOrbitCodexBridgePath() {
  return buildEntry({ transport: 'stdio' }).args[0];
}
export function buildOrbitCodexEntry(orbitPort = resolveOrbitPort()) {
  return buildEntry({ orbitPort, transport: 'stdio' });
}
export function syncCodexMcpConfig(options = {}) {
  return syncConfig({ ...options, transport: 'stdio' });
}
