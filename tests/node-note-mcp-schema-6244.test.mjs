import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../src/mcp-server.js', import.meta.url), 'utf8');

function toolBlock(name, nextName) {
  const start = source.indexOf(`name: '${name}'`);
  const end = nextName ? source.indexOf(`name: '${nextName}'`, start + 1) : source.indexOf("name: 'orbit_status'", start + 1);
  assert.notEqual(start, -1, `${name} schema missing`);
  assert.notEqual(end, -1, `${name} schema boundary missing`);
  return source.slice(start, end);
}

test('every node-note handler parameter is declared in its MCP schema', () => {
  const send = toolBlock('orbit_note_send', 'orbit_note_list');
  for (const field of ['to', 'to_agent', 'to_agent_kind', 'as_agent', 'note_type', 'body', 'evidence', 'thread_id', 'expand_participants']) {
    assert.match(send, new RegExp(`\\b${field}:`), `orbit_note_send omitted ${field}`);
  }
  for (const field of ['kind', 'source_node_id', 'source_tool', 'source_ref', 'value', 'observed_at']) {
    assert.match(send, new RegExp(`\\b${field}:`), `evidence schema omitted ${field}`);
  }

  const list = toolBlock('orbit_note_list', 'orbit_note_ack');
  for (const field of ['unread', 'as_agent', 'thread_id', 'node', 'limit', 'offset']) {
    assert.match(list, new RegExp(`\\b${field}:`), `orbit_note_list omitted ${field}`);
  }

  const ack = toolBlock('orbit_note_ack', null);
  assert.match(ack, /\bnote_id:/);
  assert.match(ack, /\bas_agent:/);
  assert.match(source, /acknowledgeNodeNote\(args\.note_id, withNoteAgent\(args, mcpSessionId\)\)/);

  const identify = toolBlock('orbit_agent_identify', 'orbit_agent_peers');
  for (const field of ['agent_kind', 'label', 'agent_id']) {
    assert.match(identify, new RegExp(`\\b${field}:`), `orbit_agent_identify omitted ${field}`);
  }
  const peers = toolBlock('orbit_agent_peers', 'orbit_note_send');
  for (const field of ['agent_kind', 'local_only', 'include_inactive']) {
    assert.match(peers, new RegExp(`\\b${field}:`), `orbit_agent_peers omitted ${field}`);
  }
});

test('node-note tools reach every client profile that can call them', async () => {
  const profile = await readFile(new URL('../src/mcp-agent-tool-profile.js', import.meta.url), 'utf8');
  for (const name of ['orbit_note_send', 'orbit_note_list', 'orbit_note_ack', 'orbit_agent_identify', 'orbit_agent_peers']) {
    assert.match(profile, new RegExp(`'${name}'`));
  }
  // #7574 deleted the ChatGPT tool allowlist: ChatGPT now receives exactly the
  // list claude.ai receives. Visibility is no longer client-name-conditional —
  // the surviving filters are the read-only authorization profile and the
  // Orbit-spawned coding-agent profile, both derived from authorization rather
  // than from the client's name.
  for (const removed of ['CHATGPT_TOOL_ALLOWLIST', 'filterToolsForChatGpt', 'isChatGptMcpClient', 'hasLoggedChatGptToolProfile']) {
    assert.doesNotMatch(source, new RegExp(removed), `${removed} must stay deleted`);
  }
});

test('human prompt approval refills linked node threads through the queue route contract', async () => {
  const queueRoutes = await readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(queueRoutes, /engageNodeThreadsForPrompt = \(\) =>/);
  assert.match(queueRoutes, /recordHumanPromptApproval\(entry\.id\)/);
  assert.match(queueRoutes, /recordHumanPromptApproval\(refreshed\.id\)/);
  assert.match(server, /engageNodeThreadsForPrompt,/);
});
