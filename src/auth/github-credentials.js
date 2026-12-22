// Shared by availability and execution. The injected reader uses the vault's
// asynchronous cached path in production; environment-only checks never read it.
export async function resolveGitHubCredentials(env = process.env, readSecret = async () => null) {
  const names = [
    ['ORBIT_GITHUB_CLIENT_ID', 'orbit_github_client_id'],
    ['ORBIT_GITHUB_CLIENT_SECRET', 'orbit_github_client_secret'],
  ];
  const values = [];
  const missingKeys = [];
  let vaultUnavailable = false;
  for (const [envKey, vaultKey] of names) {
    let value = String(env?.[envKey] || '').trim();
    if (!value) {
      try { value = String(await readSecret(vaultKey) || '').trim(); }
      catch { vaultUnavailable = true; }
    }
    values.push(value);
    if (!value) missingKeys.push(envKey);
  }
  return {
    clientId: values[0], clientSecret: values[1],
    capability: {
      available: missingKeys.length === 0,
      missingKeys,
      reason: !missingKeys.length ? null : vaultUnavailable
        ? 'GitHub sign-in credentials could not be read — unlock or reconnect your vault and try again, or use Google'
        : 'GitHub sign-in is not configured on this machine — reconnect your vault or use Google',
    },
  };
}

export async function requireGitHubCredentials(env, readSecret) {
  const resolved = await resolveGitHubCredentials(env, readSecret);
  if (!resolved.capability.available) throw new Error(resolved.capability.reason);
  return { clientId: resolved.clientId, clientSecret: resolved.clientSecret };
}
