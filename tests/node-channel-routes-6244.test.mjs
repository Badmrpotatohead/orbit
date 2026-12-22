import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import express from 'express';

import {
  HANDOFF_MAX_FILE_BYTES,
  HANDOFF_MAX_FILES_PER_NODE,
  HANDOFF_PAGE_SIZE,
  HANDOFF_PREVIEW_CHARS,
  mountNodeChannelRoutes,
} from '../src/routes/node-channel.js';

async function harness() {
  const app = express();
  const calls = [];
  mountNodeChannelRoutes(app, {
    requireLocalhost: (_req, _res, next) => next(),
    listNodes: () => [{ nodeId: 'local-node', nodeLabel: 'This machine', isLocal: true }],
    localHandoffReader: {
      list: async () => {
        calls.push({ tool: 'list' });
        return { files: [
        { source: 'project', name: 'handoffs/valid', title: 'Valid', sizeBytes: 42, lastModified: '2026-08-11T12:00:00Z' },
        { source: 'project', name: 'handoffs/nested/invalid', sizeBytes: 10, lastModified: '2026-08-11T12:00:00Z' },
        { source: 'global', name: 'handoffs/global', sizeBytes: 10, lastModified: '2026-08-11T12:00:00Z' },
        { source: 'project', name: 'handoffs/large', title: 'Large', sizeBytes: HANDOFF_MAX_FILE_BYTES + 1, lastModified: '2026-08-10T12:00:00Z' },
        ] };
      },
      read: async (name) => {
        calls.push({ tool: 'read', name });
        return `# ${name}\ncontent`;
      },
    },
    requestRemoteMcpTool: async () => { throw new Error('not used'); },
    sendNodeNote: (body) => ({ note: body }),
    listNodeNotes: () => ({ notes: [], count: 0, unreadNotes: 0 }),
    acknowledgeNodeNote: (noteId) => ({ noteId }),
    engageNodeNoteThread: (threadId) => ({ threadState: { threadId } }),
    getNodeNoteUnreadSummary: () => ({ unreadNotes: 0, oldestUnreadAt: null, oldestUnreadAgeMs: null }),
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('handoff reader is confined, bounded, paginated, lazy, and explicitly refreshed', async () => {
  const h = await harness();
  try {
    const first = await fetch(`${h.base}/api/node-channel/handoffs?page=1`).then((response) => response.json());
    assert.equal(first.pageSize, HANDOFF_PAGE_SIZE);
    assert.equal(first.limits.maxFilesPerNode, HANDOFF_MAX_FILES_PER_NODE);
    assert.equal(first.limits.maxFileBytes, HANDOFF_MAX_FILE_BYTES);
    assert.equal(first.limits.previewChars, HANDOFF_PREVIEW_CHARS);
    assert.deepEqual(first.files.map((file) => file.name), ['handoffs/valid', 'handoffs/large']);
    assert.match(first.files[0].preview, /handoffs\/valid/);
    assert.equal(first.files[1].tooLarge, true);
    assert.equal(h.calls.filter((call) => call.tool === 'list').length, 1);
    assert.equal(h.calls.filter((call) => call.tool === 'read').length, 1, 'oversized file was read for preview');

    await fetch(`${h.base}/api/node-channel/handoffs?page=1`).then((response) => response.json());
    assert.equal(h.calls.filter((call) => call.tool === 'list').length, 1, 'cached manifest was walked again');
    assert.equal(h.calls.filter((call) => call.tool === 'read').length, 1, 'cached preview was read again');

    await fetch(`${h.base}/api/node-channel/handoffs?page=1&refresh=true`).then((response) => response.json());
    assert.equal(h.calls.filter((call) => call.tool === 'list').length, 2);

    const traversal = await fetch(`${h.base}/api/node-channel/handoffs/open?node=local-node&name=handoffs%2F..%2Fsecret`);
    assert.equal(traversal.status, 400);
    const tooLarge = await fetch(`${h.base}/api/node-channel/handoffs/open?node=local-node&name=handoffs%2Flarge`);
    assert.equal(tooLarge.status, 413);
  } finally {
    await h.close();
  }
});

test('handoff HTTP routes cannot reach the generic MCP dispatcher', async () => {
  const routeSource = await readFile(new URL('../src/routes/node-channel.js', import.meta.url), 'utf8');
  const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const mountStart = serverSource.indexOf('mountNodeChannelRoutes(app');
  const mountEnd = serverSource.indexOf('// File Browser endpoints', mountStart);
  const mountSource = serverSource.slice(mountStart, mountEnd);

  assert.doesNotMatch(routeSource, /executeLocalMcpTool|executeMcpTool/);
  assert.match(mountSource, /createLocalHandoffReader/);
  assert.doesNotMatch(mountSource, /executeMcpTool|_mcpServer/);
});
