import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  auditRemediationCallers,
  inventoryNamedDiagnosticValues,
} from './helpers/enforcement-wiring-inventory.mjs';

const root = resolve(import.meta.dirname, '..');

// Each exception is a compatibility surface whose live replacement and removal
// follow-up are documented under "Allowlist justification" in the audit.
const REMEDIATION_CALLER_ALLOWLIST = Object.freeze({
  recoverQueueRowBeforeClaim: 'retired unsafe pre-claim shortcut; proposed #6298 removes the export',
  repairVerificationContractRows: 'synchronous test adapter; async maintenance consumer is live; proposed #6298 narrows the export',
  settleAdvisoryVerificationRows: 'synchronous test adapter; async maintenance consumer is live; proposed #6298 narrows the export',
});

function gate(options = {}) {
  return auditRemediationCallers(root, {
    allowlist: REMEDIATION_CALLER_ALLOWLIST,
    ...options,
  });
}

test('#6297 every exported remediation symbol has a non-test caller or an audited exception', () => {
  const result = gate();
  assert.ok(result.inventory.length > 0, 'the mechanical export inventory must not be empty');
  assert.deepEqual(
    result.dead.map(item => `${item.name} (${item.file}:${item.line})`),
    [],
    'orphaned remediation exports:\n' + result.dead
      .map(item => `- ${item.name} (${item.file}:${item.line})`)
      .join('\n'),
  );
  assert.deepEqual(result.staleAllowlist, [], 'remove stale remediation allowlist entries after wiring/removal');
});

test('#6297 negative proof: reverting the completion expiry call makes the gate report it dead', () => {
  const result = gate({
    mutateSource: (file, source) => file === 'src/server.js'
      ? source.replace(/queueExpireCompletionFinalization\s*\(/g, 'revertedExpireCompletionFinalization(')
      : source,
  });
  assert.ok(
    result.dead.some(item => item.name === 'expireCompletionFinalization'),
    'the pre-wiring mutation must strand expireCompletionFinalization',
  );
});

test('#6297 every locally computed named diagnostic, evidence, or reason escapes its declaration', () => {
  const values = inventoryNamedDiagnosticValues(root);
  const dropped = values.filter(item => item.laterReferences === 0 && item.externalReferences === 0);
  assert.ok(values.length > 0, 'the mechanical named-signal inventory must not be empty');
  assert.deepEqual(
    dropped.map(item => `${item.name} (${item.file}:${item.line})`),
    [],
    'computed and dropped diagnostic/evidence/reason values:\n' + dropped
      .map(item => `- ${item.name} (${item.file}:${item.line})`)
      .join('\n'),
  );
  const serverSource = readFileSync(resolve(root, 'src/server.js'), 'utf8');
  assert.match(serverSource, /sessionResult\s*=\s*_sessionFailedReason\s*;/,
    'the derived session failure reason must reach the persisted terminal result');
});
