import { readFileSync, writeFileSync } from 'node:fs';
import { countVaultSecretMatches, redactVaultSecrets } from './vault-redaction.js';

export function scrubVaultSecretFile(filePath, { entries, fix = false } = {}) {
  const before = readFileSync(filePath, 'utf8');
  const hits = countVaultSecretMatches(before, entries);
  if (fix && hits.total > 0) {
    writeFileSync(filePath, redactVaultSecrets(before, entries), 'utf8');
  }
  return { file: filePath, fixed: !!fix && hits.total > 0, ...hits };
}

export function scrubVaultSecretFiles(filePaths, options = {}) {
  return (filePaths || []).map((filePath) => {
    try {
      return scrubVaultSecretFile(filePath, options);
    } catch (err) {
      return { file: filePath, fixed: false, total: 0, services: {}, error: err.message };
    }
  });
}
