import { detectServices, getServiceConfig, getServiceUrl } from '../mcp-registry.js';
import { auditVaultAccess, buildVaultGetResult, refreshVaultRedactionCache } from '../vault-boundary.js';
import { orbitVaultSearch, orbitVaultSet } from '../vault-mcp.js';
import { getSecret, isVaultInitialized, listSecrets, loadVault } from '../vault.js';

export const VAULT_TOOL_NAMES = Object.freeze([
  'orbit_vault_list',
  'orbit_vault_get',
  'orbit_vault_search',
  'orbit_vault_set',
  'orbit_mcp_detect_services',
  'orbit_vault_detect_services',
  'orbit_mcp_get_service_url',
]);

export function createVaultToolCategory({ config } = {}) {
  return {
    category: 'vault',
    toolNames: VAULT_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      const { effectiveProjectSlug, mcpSessionId = 'local', options = {}, originContext = {} } = context;
      // ── orbit_vault_list ──
      if (name === 'orbit_vault_list') {
        const secrets = listSecrets();
        if (secrets.length === 0) {
          return { content: [{ type: 'text', text: isVaultInitialized() ? 'Vault is empty.' : 'Vault not initialized. Run `orbit vault init` first.' }] };
        }
        // Vault lists are small metadata payloads; bypass the generic MCP truncator so every key is returned.
        return { content: [{ type: 'text', text: JSON.stringify(secrets) }], noTruncate: true };
      }

      // ── orbit_vault_get ──
      if (name === 'orbit_vault_get') {
        if (!args.service) return { content: [{ type: 'text', text: '"service" parameter is required.' }], isError: true };
        try {
          const key = getSecret(args.service);
          if (key === null) return { content: [{ type: 'text', text: `Service '${args.service}' not found in vault. Use orbit_vault_list to see available services.` }], isError: true };
          refreshVaultRedactionCache(loadVault, { force: true });
          const result = buildVaultGetResult({
            service: args.service,
            value: key,
            maskByDefault: config.vault?.maskGetByDefault !== false,
            unmask: args.unmask === true,
          });
          if (result.unmasked) {
            auditVaultAccess({
              service: args.service,
              reason: result.auditReason,
              callerContext: {
                tool: name,
                sessionId: mcpSessionId,
                project: effectiveProjectSlug || null,
                origin: originContext?.origin || 'individual',
                accountId: originContext?.accountId || null,
                socketLocal: options.isSocketLocal === true,
              },
            });
          }
          return {
            content: [{ type: 'text', text: result.text }],
            ...(result.unmasked ? { vaultUnmaskAuthorized: true } : {}),
          };
        } catch (err) {
          return { content: [{ type: 'text', text: `Vault error: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_vault_search ──
      if (name === 'orbit_vault_search') {
        if (!args.query) return { content: [{ type: 'text', text: '"query" parameter is required.' }], isError: true };
        try {
          const result = orbitVaultSearch(args);
          refreshVaultRedactionCache(loadVault, { force: true });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !!result.error };
        } catch (err) {
          return { content: [{ type: 'text', text: `Vault error: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_vault_set ──
      if (name === 'orbit_vault_set') {
        try {
          const result = await orbitVaultSet(args);
          refreshVaultRedactionCache(loadVault, { force: true });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !!result.error };
        } catch (err) {
          return { content: [{ type: 'text', text: `Vault error: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_mcp_detect_services / orbit_vault_detect_services ──
      if (name === 'orbit_mcp_detect_services' || name === 'orbit_vault_detect_services') {
        const services = detectServices();
        return { content: [{ type: 'text', text: JSON.stringify(services, null, 2) }] };
      }

      // ── orbit_mcp_get_service_url ──
      if (name === 'orbit_mcp_get_service_url') {
        if (!args.service) return { content: [{ type: 'text', text: '"service" parameter is required.' }], isError: true };
        const result = getServiceUrl(args.service);
        if (result) {
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        const cfg = getServiceConfig(args.service);
        if (cfg) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'no_mcp', label: cfg.label, description: cfg.description || '' }) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ error: 'not_found' }) }] };
      }


      return undefined;
    },
  };
}
