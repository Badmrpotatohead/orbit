// Board MCP tools deliberately have no authority policy of their own. They
// attach stable MCP/run attribution and relay to the localhost board routes;
// BoardStore remains the only authority decision point.

import { resolveOrbitPort } from './orbit-port.js';

export const BOARD_MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_board_list',
    description: 'List Boards. Every MCP call is automation, never a human action. This read-only tool is available to workers, authors, and people.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project slug.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Optional Board scope filter.' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_board_read',
    description: 'Read a Board. Set text=true for a markdown reduction when you have no HTML renderer. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID from orbit_board_list.' },
        text: { type: 'boolean', description: 'Return a CLI-friendly markdown reduction instead of the HTML document.' },
      },
      required: ['board_id'],
    },
  },
  {
    name: 'orbit_board_activate',
    description: 'Make a Board active within its project or global scope. Queued workers cannot organize Boards, including activation; use this only from a direct author session. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID from orbit_board_list.' },
      },
      required: ['board_id'],
    },
  },
  {
    name: 'orbit_board_update',
    description: 'Rename a Board and/or move it between a project and global scope. Pass project=null for global. Moving scope leaves the Board inactive. Queued workers cannot organize Boards or update metadata; use this only from a direct author session. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID from orbit_board_list.' },
        title: { type: 'string', description: 'Optional replacement title.' },
        project: { type: ['string', 'null'], description: 'Optional project slug, or null to make the Board global.' },
      },
      required: ['board_id'],
    },
  },
  {
    name: 'orbit_board_delete',
    description: 'Soft-delete a Board into the Boards Archive. Queued workers cannot organize or delete Boards; use this only from a direct author session. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID from orbit_board_list.' },
      },
      required: ['board_id'],
    },
  },
  {
    name: 'orbit_board_write',
    description: 'Create a Board or replace its HTML document. For each checkable item, use one data-board-item="kebab-slug" element with a heading and short paragraph; do not style items. Use plain headings and paragraphs between items for narrative. Omit board_id and include project to create the first project-scoped Board; direct author sessions may do this, while queued workers cannot create or rewrite Board documents. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Existing Board ID. Omit to create a Board.' },
        title: { type: 'string', description: 'Required when creating a Board.' },
        project: { type: 'string', description: 'Include the project slug when creating a project-scoped Board.' },
        html: { type: 'string', description: 'Complete Board HTML document.' },
      },
      required: ['html'],
    },
  },
  {
    name: 'orbit_board_claim',
    description: 'Record completion evidence as Needs verification. This is the worker-safe Board write: queued workers may claim an item but cannot verify it. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID.' },
        slug: { type: 'string', description: 'Board item slug.' },
        commit: { type: 'string', description: 'Optional commit hash evidence.' },
        prompt: { type: 'string', description: 'Optional Orbit prompt number evidence.' },
        note: { type: 'string', description: 'Optional completion note. Omit it to keep the current note. Pass an empty string to clear the note.' },
      },
      required: ['board_id', 'slug'],
    },
  },
  {
    name: 'orbit_board_status',
    description: 'Set a Board item to open, active, blocked, or dropped. Queued workers may only set blocked and must provide a reason; direct author sessions may set every listed status. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID.' },
        slug: { type: 'string', description: 'Board item slug.' },
        status: { type: 'string', enum: ['open', 'active', 'blocked', 'dropped'], description: 'New item status.' },
        reason: { type: 'string', description: 'Required for blocked.' },
      },
      required: ['board_id', 'slug', 'status'],
    },
  },
  {
    name: 'orbit_board_verify',
    description: 'Promote a Board item to Verified only after independent review. A queued-work agent must call orbit_board_claim instead; workers cannot verify their own work. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID.' },
        slug: { type: 'string', description: 'Board item slug.' },
        assertion: { type: 'string', description: 'Required free-text statement explaining why this evidence satisfies this item.' },
        evidence: { type: 'object', description: 'Optional replacement evidence: exactly one of commit, prompt, or human.', additionalProperties: true },
      },
      required: ['board_id', 'slug', 'assertion'],
    },
  },
  {
    name: 'orbit_board_attach_asset',
    description: 'Attach a PNG, JPEG, WebP, or GIF asset to a Board. Direct author sessions may attach assets; queued workers cannot. Every MCP call is automation, never a human action.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID.' },
        data_base64: { type: 'string', description: 'Base64-encoded PNG, JPEG, WebP, or GIF bytes.' },
        label: { type: 'string', description: 'Optional human-readable source label.' },
      },
      required: ['board_id', 'data_base64'],
    },
  },
]);

export function isBoardMcpTool(name) {
  return BOARD_MCP_TOOL_DEFINITIONS.some(tool => tool.name === name);
}

export function boardMcpIdentityHeaders({ mcpSessionId, queueRowId = null } = {}) {
  const sessionId = String(mcpSessionId || 'unknown').trim() || 'unknown';
  const queuedRun = String(queueRowId || '').trim();
  return {
    'x-orbit-surface': 'automation',
    'x-orbit-session-id': `mcp:${sessionId}`,
    'x-orbit-actor': queuedRun ? 'Orbit queued worker' : 'Direct MCP author session',
    ...(queuedRun
      ? { 'x-orbit-managed': 'true', 'x-orbit-queue-row-id': queuedRun }
      : { 'x-orbit-role': 'author' }),
  };
}

function result(data, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], ...(isError ? { isError: true } : {}) };
}

async function relay(fetchImpl, url, { method = 'GET', headers, body } = {}) {
  const response = await fetchImpl(url, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: `Board route returned non-JSON (HTTP ${response.status})`, body: text.slice(0, 200) }; }
  return result(data, !response.ok);
}

export async function executeBoardMcpTool(name, args = {}, {
  port,
  mcpSessionId,
  queueRowId = null,
  fetchImpl = fetch,
} = {}) {
  const baseUrl = `http://localhost:${port || resolveOrbitPort()}`;
  const headers = boardMcpIdentityHeaders({ mcpSessionId, queueRowId });
  const jsonHeaders = { ...headers, 'content-type': 'application/json' };
  const boardId = encodeURIComponent(String(args.board_id || ''));

  try {
    if (name === 'orbit_board_list') {
      const query = new URLSearchParams();
      if (args.project !== undefined) query.set('project', String(args.project));
      if (args.scope !== undefined) query.set('scope', String(args.scope));
      return relay(fetchImpl, `${baseUrl}/boards${query.size ? `?${query}` : ''}`, { headers });
    }
    if (name === 'orbit_board_read') return relay(fetchImpl, `${baseUrl}/boards/${boardId}${args.text === true ? '?text=true' : ''}`, { headers });
    if (name === 'orbit_board_activate') return relay(fetchImpl, `${baseUrl}/boards/${boardId}/activate`, { method: 'POST', headers: jsonHeaders, body: '{}' });
    if (name === 'orbit_board_update') {
      const updates = {};
      if (Object.prototype.hasOwnProperty.call(args, 'title')) updates.title = args.title;
      if (Object.prototype.hasOwnProperty.call(args, 'project')) updates.project = args.project;
      return relay(fetchImpl, `${baseUrl}/boards/${boardId}/meta`, { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify(updates) });
    }
    if (name === 'orbit_board_delete') return relay(fetchImpl, `${baseUrl}/boards/${boardId}`, { method: 'DELETE', headers: jsonHeaders });
    if (name === 'orbit_board_write') {
      if (args.board_id) return relay(fetchImpl, `${baseUrl}/boards/${boardId}/document`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ html: args.html }) });
      return relay(fetchImpl, `${baseUrl}/boards`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ title: args.title, project: args.project, html: args.html, source: 'mcp' }) });
    }
    if (name === 'orbit_board_claim') return relay(fetchImpl, `${baseUrl}/boards/${boardId}/items/${encodeURIComponent(String(args.slug || ''))}/claim`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ commit: args.commit, prompt: args.prompt, note: args.note }) });
    if (name === 'orbit_board_status') return relay(fetchImpl, `${baseUrl}/boards/${boardId}/items/${encodeURIComponent(String(args.slug || ''))}/status`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ status: args.status, reason: args.reason }) });
    if (name === 'orbit_board_verify') return relay(fetchImpl, `${baseUrl}/boards/${boardId}/items/${encodeURIComponent(String(args.slug || ''))}/verify`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ assertion: args.assertion, evidence: args.evidence }) });
    if (name === 'orbit_board_attach_asset') {
      const bytes = Buffer.from(String(args.data_base64 || ''), 'base64');
      const form = new FormData();
      form.append('file', new Blob([bytes]), 'asset');
      if (args.label) form.append('label', String(args.label));
      return relay(fetchImpl, `${baseUrl}/boards/${boardId}/assets`, { method: 'POST', headers, body: form });
    }
    return result({ error: `Unknown Board MCP tool: ${name}` }, true);
  } catch (error) {
    return result({ error: 'Board route request failed.', message: error.message }, true);
  }
}
