// Parent corpus: d422c6dc3^ (bc9595d6b86120e9bcb6597375bef4762c7f0289).
// Minimal extraction of src/vault.js plus a real GET caller from src/server.js.
import { writeFileSync } from 'node:fs';

export function saveVault(data) {
  const encrypted = encryptVault(data, getMasterPassword());
  writeFileSync(VAULT_PATH, JSON.stringify(encrypted, null, 2), 'utf8');
}

export function getSecret(service, projectSlug = null) {
  const vault = loadVault();
  const entry = vault.secrets[service];
  if (!entry) return null;
  const now = Date.now();
  const prevAccessed = entry.lastAccessed ? Date.parse(entry.lastAccessed) : 0;
  if (!prevAccessed || Number.isNaN(prevAccessed) || (now - prevAccessed) >= LAST_ACCESSED_PERSIST_INTERVAL_MS) {
    entry.lastAccessed = new Date(now).toISOString();
    saveVault(vault);
  }
  return entry.key;
}

app.get('/api/builder/status', requireLocalhostOrToken, (_req, res) => {
  const anthropicKey = getSecret('ANTHROPIC_API_KEY') || getSecret('anthropic') || getSecret('anthropic-api');
  res.json({ apiKeyFound: !!anthropicKey });
});
