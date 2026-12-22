#!/usr/bin/env node
// ============================================================
// Orbit — Phase 1d verification script
// ============================================================
// Exercises one binding inside and outside withApolloContext.
// Asserts audit line is emitted in the first case and skipped
// in the second. Exit 0 on success.

import { withApolloContext, getCurrentApolloContext } from '../src/apollo/context-storage.js';
import { _createWithAudit } from '../src/apollo/audit-wrapper.js';
import { ok } from '../src/apollo/envelope.js';

const logs = [];
const withAudit = _createWithAudit((entry) => logs.push(entry));

const testBinding = withAudit('orbit.verify', function (config, { projectSlug } = {}) {
  return ok({ verified: true }, `verification for ${projectSlug}`);
});

// Case 1: inside withApolloContext — audit should fire
await withApolloContext({ conversationId: 'verify-c', turnId: 'verify-t' }, async () => {
  const result = await testBinding({}, { projectSlug: 'test' });
  if (result.status !== 'ok') {
    console.error('FAIL: expected ok envelope, got', result.status);
    process.exit(1);
  }
});

if (logs.length !== 1) {
  console.error(`FAIL: expected 1 audit line inside withApolloContext, got ${logs.length}`);
  process.exit(1);
}
if (logs[0].conversationId !== 'verify-c' || logs[0].turnId !== 'verify-t') {
  console.error('FAIL: audit line has wrong context IDs', logs[0]);
  process.exit(1);
}

// Case 2: outside withApolloContext, no ctx param — audit should skip
const beforeCount = logs.length;
const result2 = await testBinding({}, { projectSlug: 'test' });
if (result2.status !== 'ok') {
  console.error('FAIL: expected ok envelope outside context, got', result2.status);
  process.exit(1);
}
if (logs.length !== beforeCount) {
  console.error(`FAIL: expected no new audit line outside withApolloContext, got ${logs.length - beforeCount}`);
  process.exit(1);
}

console.log('PASS: Phase 1d verification — audit emitted inside withApolloContext, skipped outside');
process.exit(0);
