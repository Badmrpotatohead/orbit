// One policy for compare, import and save-to-all. Normalize underscores before matching.
export const MACHINE_SPECIFIC_VAULT_SERVICES = Object.freeze([
  /^oauth-jwt-secret$/, /^tunnel-secret$/, /^web-push-vapid$/,
  /^orbit-mobile-upload-token$/, /^sivants-api-key$/, /^sivants-node-id$/,
  /^sivants-node-label$/, /^sivants-node-provisioning-error$/,
  /^sivants-tunnel-secret$/, /^bridge-token-/, /^github-webhook-secret-/,
  /^sivants-system-/, /^memtrace.*license/, /^memtrace.*licence/,
  /-provisioned-for$/,
]);

export function isMachineSpecificVaultService(service) {
  const slug = String(service || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return MACHINE_SPECIFIC_VAULT_SERVICES.some(pattern => pattern.test(slug));
}
