#!/usr/bin/env node
import { scanStagedIndex } from './git-secret-introductions.mjs';

try {
  const result = scanStagedIndex(process.cwd());
  for (const finding of result.findings) console.error(`[credential-gate] ${finding.ruleId}: ${finding.path}:${finding.line}`);
  console.error(`[credential-gate] Vault known-secret enrichment: ${result.knownSecretEnrichment}.`);
  if (result.findings.length) {
    console.error(`[credential-gate] Pre-commit rejected: ${result.findings.length} introduced credential(s).`);
    console.error('Remove the credential from the staged content before committing. If this is a real credential that has been shared elsewhere, rotate it.');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`[credential-gate] Pre-commit rejected: staged content could not be scanned (${error.message}).`);
  process.exitCode = 1;
}
