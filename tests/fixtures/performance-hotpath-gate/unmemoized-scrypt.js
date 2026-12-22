// Parent corpus: 42235f577^ (baaa40c1b4be0afbee35951b0ac2b97cf0d2ce11).
// The deriveKey body and builder-status loop are extracted from the parent tree.
import { scryptSync } from 'node:crypto';

export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
export function deriveKey(password, salt) {
  return scryptSync(password, salt, 32, { ...SCRYPT_PARAMS });
}
function decryptVault(stored, password) {
  return decrypt(stored, deriveKey(password, stored.salt));
}
function loadVault() {
  return decryptVault(readVault(), getMasterPassword());
}
function getSecret(name) {
  return loadVault().secrets[name]?.key || null;
}

app.get('/api/builder/status', requireLocalhostOrToken, (_req, res) => {
  let googleKey = null;
  for (const k of GOOGLE_KEY_CANDIDATES) {
    try { googleKey = getSecret(k); if (googleKey) break; } catch { /* skip */ }
  }
  res.json({ googleKey: !!googleKey });
});
