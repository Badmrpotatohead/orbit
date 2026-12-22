import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  attachMcpActingNodeEnvelope,
  MCP_AMBIGUOUS_WRITE_REASONS,
  MCP_PROVENANCE_READ_TOOL_NAMES,
  MCP_READ_TOOL_NAMES,
  MCP_WRITE_TOOL_NAMES,
  shouldAttachMcpActingNode,
} from '../src/mcp-tool-effects.js';
import { NODE_IDENTITY_VAULT_SERVICES } from '../src/node-identity-response.js';
import { redactVaultToolResult, setVaultRedactionEntries } from '../src/vault-redaction.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ACTING_NODE = {
  nodeId: '337968c1-1111-4111-8111-111111111111',
  nodeLabel: 'sivants@Chriss-Mac-mini.local',
  platform: 'darwin',
};

// Classification rule: a tool is a write if any successful invocation can
// mutate local state, start/stop a process, spend money, or cause an external
// side effect. Mixed-mode tools are writes and carry an explicit reason in
// MCP_AMBIGUOUS_WRITE_REASONS. Every built-in definition must be explicitly
// inventoried as read or write; names and descriptions are never used as a
// predicate because they can silently drift.
export function assertMcpToolEffectCoverage(toolNames) {
  const overlaps = toolNames.filter((name) => MCP_WRITE_TOOL_NAMES.has(name) && MCP_READ_TOOL_NAMES.has(name));
  const missing = toolNames.filter((name) => !MCP_WRITE_TOOL_NAMES.has(name) && !MCP_READ_TOOL_NAMES.has(name));
  const stale = [...MCP_WRITE_TOOL_NAMES, ...MCP_READ_TOOL_NAMES].filter((name) => !toolNames.includes(name));
  assert.deepEqual(overlaps, [], `MCP tools classified as both read and write: ${overlaps.join(', ')}`);
  assert.deepEqual(stale, [], `MCP effect inventory contains tools that are no longer registered: ${stale.join(', ')}`);
  assert.deepEqual(
    missing,
    [],
    `MCP tool effect coverage missing: ${missing.join(', ')}. Classify each tool in src/mcp-tool-effects.js; add mutations to MCP_WRITE_TOOL_NAMES so attachMcpActingNodeEnvelope stamps actingNode, or add a genuinely read-only tool to MCP_READ_TOOL_NAMES.`,
  );
}

test('every built-in MCP tool has one explicit read/write classification', () => {
  assertMcpToolEffectCoverage(extractBuiltInMcpToolNames(root));
});

test('every classified write returns the acting-node envelope through the runtime helper', () => {
  for (const toolName of MCP_WRITE_TOOL_NAMES) {
    const result = attachMcpActingNodeEnvelope(toolName, {
      content: [{ type: 'text', text: JSON.stringify({ success: true, toolName }) }],
    }, ACTING_NODE);
    const payload = JSON.parse(result.content[0].text);
    assert.deepEqual(payload.actingNode, {
      ...ACTING_NODE,
      nodeIdPrefix: '337968c1',
    }, `${toolName} did not return actingNode`);
  }
});

test('requested node disagreement reports the request and authoritative landing node', () => {
  const result = attachMcpActingNodeEnvelope('orbit_queue_prompt', {
    content: [{ type: 'text', text: JSON.stringify({
      queued: true,
      id: 6408,
      actingNode: { nodeId: 'caller-supplied-lie' },
      nodeRouting: { matchedActingNode: true },
    }) }],
  }, ACTING_NODE, { requestedNode: 'ea040ef5-2222-4222-8222-222222222222' });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.actingNode.nodeId, ACTING_NODE.nodeId);
  assert.deepEqual(payload.nodeRouting, {
    requestedNode: 'ea040ef5-2222-4222-8222-222222222222',
    matchedActingNode: false,
    message: 'Requested node ea040ef5-2222-4222-8222-222222222222 differs from the node that actually handled this result. actingNode is authoritative.',
  });
});

test('plain text and array write results retain their payload and receive a separate envelope block', () => {
  for (const text of ['write completed', JSON.stringify([{ success: true }])]) {
    const result = attachMcpActingNodeEnvelope('orbit_write_file', {
      content: [{ type: 'text', text }],
    }, ACTING_NODE);
    assert.equal(result.content[0].text, text);
    assert.equal(JSON.parse(result.content[1].text).actingNode.nodeId, ACTING_NODE.nodeId);
  }
});

test('identity failure records an incomplete envelope and never blocks the write result', () => {
  const result = attachMcpActingNodeEnvelope('orbit_delete_file', {
    content: [{ type: 'text', text: JSON.stringify({ deleted: true }) }],
  }, { platform: 'darwin' });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.deleted, true);
  assert.equal(payload.actingNode.nodeId, null);
  assert.equal(payload.actingNodeResolution.status, 'incomplete');
  assert.match(payload.actingNodeResolution.message, /write was not blocked/);
});

test('ambiguous operations are explicit writes and the two status reads intentionally carry provenance', () => {
  for (const toolName of Object.keys(MCP_AMBIGUOUS_WRITE_REASONS)) {
    assert.ok(MCP_WRITE_TOOL_NAMES.has(toolName), `${toolName} ambiguity reason must classify it as a write`);
    assert.ok(MCP_AMBIGUOUS_WRITE_REASONS[toolName].length > 10);
  }
  assert.deepEqual([...MCP_PROVENANCE_READ_TOOL_NAMES].sort(), ['orbit_git_status', 'orbit_server_status']);
  assert.equal(shouldAttachMcpActingNode('orbit_git_status'), true);
  assert.equal(shouldAttachMcpActingNode('orbit_status'), false);
});

test('coverage failure names an unclassified tool and tells the author how to fix it', () => {
  assert.throws(
    () => assertMcpToolEffectCoverage([...extractBuiltInMcpToolNames(root), 'orbit_new_write_without_envelope'].sort()),
    /MCP tool effect coverage missing: orbit_new_write_without_envelope[\s\S]*MCP_WRITE_TOOL_NAMES[\s\S]*attachMcpActingNodeEnvelope/,
  );
});

test('identity exemptions remain exactly three services and unrelated secrets stay redacted', () => {
  assert.deepEqual(NODE_IDENTITY_VAULT_SERVICES, [
    'sivants-node-id',
    'sivants-node-label',
    'sivants-node-key-provisioned-for',
  ]);
  const secrets = {
    apiKey: 'sk-orbit-api-key-6408',
    relayToken: 'relay-token-6408',
    oauthSecret: 'oauth-secret-6408',
  };
  setVaultRedactionEntries([
    { service: 'sivants-node-id', value: ACTING_NODE.nodeId },
    { service: 'sivants-node-label', value: ACTING_NODE.nodeLabel },
    { service: 'sivants-api-key', value: secrets.apiKey },
    { service: 'relay-token', value: secrets.relayToken },
    { service: 'oauth-secret', value: secrets.oauthSecret },
  ]);
  try {
    const stamped = attachMcpActingNodeEnvelope('orbit_vault_set', {
      content: [{ type: 'text', text: JSON.stringify({ success: true, ...secrets }) }],
    }, ACTING_NODE);
    const redacted = redactVaultToolResult(stamped, { exemptServices: NODE_IDENTITY_VAULT_SERVICES });
    const payload = JSON.parse(redacted.content[0].text);
    assert.equal(payload.actingNode.nodeId, ACTING_NODE.nodeId);
    assert.equal(payload.apiKey, '[VAULT:sivants-api-key]');
    assert.equal(payload.relayToken, '[VAULT:relay-token]');
    assert.equal(payload.oauthSecret, '[VAULT:oauth-secret]');
  } finally {
    setVaultRedactionEntries([]);
  }
});

test('dispatcher posture is record-only and relay requests are not rejected by requested-node validation', () => {
  const serverSource = readFileSync(join(root, 'src', 'mcp-server.js'), 'utf8');
  assert.match(serverSource, /Record, do not block: provenance is an annotation/);
  assert.match(serverSource, /if \(originContext\?\.origin === 'relay'\) return null/);
  assert.match(serverSource, /attachMcpActingNodeEnvelope\(name, prepared, actingNode/);
  assert.match(serverSource, /vaultRedactionExemptServices: NODE_IDENTITY_VAULT_SERVICES/);
});
