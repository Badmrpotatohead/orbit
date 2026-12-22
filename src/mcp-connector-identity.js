/**
 * Forward credential evidence, never a pre-resolved role. The target node must
 * validate the bearer against its own token store/ownership record.
 */
export function buildForwardedMcpCredential(headers = {}) {
  const raw = headers.authorization ?? headers.Authorization;
  const match = /^Bearer\s+(.+)$/i.exec(String(raw || '').trim());
  return match ? { authorization: `Bearer ${match[1]}` } : {};
}
