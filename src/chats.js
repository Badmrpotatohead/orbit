// ============================================================
// Orbit — Conversation Persistence
// ============================================================
// Stores conversations as JSON files in:
//   the canonical chats directory

import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chatsDir as _chatsBaseDir } from './paths.js';
import { normalizeToolHistory } from './tool-result-provenance.js';

function chatsDir(project) {
  const d = join(_chatsBaseDir, project);
  mkdirSync(d, { recursive: true });
  return d;
}

function convPath(project, id) {
  return join(chatsDir(project), `${id}.json`);
}

/** Derive a title from the first user message (≤60 chars, word-boundary truncated). */
function autoTitle(messages) {
  const first = messages?.find(m => m.role === 'user');
  if (!first) return 'New conversation';
  const text = String(first.content || '').trim().replace(/\s+/g, ' ');
  if (text.length <= 60) return text || 'New conversation';
  const cut = text.slice(0, 60);
  const sp  = cut.lastIndexOf(' ');
  return (sp > 20 ? cut.slice(0, sp) : cut) + '…';
}

function normalizeConversation(conv) {
  if (!conv) return conv;
  return {
    ...conv,
    starred: conv.starred === true || conv.starred === 1,
    folder: typeof conv.folder === 'string' ? conv.folder : null,
    messages: normalizeToolHistory(Array.isArray(conv.messages) ? conv.messages : []),
  };
}

// ── CRUD ─────────────────────────────────────────────────────

/**
 * Save (create or update) a conversation.
 * If `id` is provided and the file exists, `created` timestamp is preserved.
 * Returns the full conversation object.
 */
export function saveConversation({ id, project, provider, model, messages, title, totalTokens, starred, folder }) {
  const convId   = id || randomUUID();
  const existing = loadConversation(project, convId);
  const now      = new Date().toISOString();

  const conv = {
    id:          convId,
    project,
    provider:    provider    || existing?.provider || 'anthropic',
    model:       model       || existing?.model || '',
    title:       title !== undefined ? (title || autoTitle(messages) || 'New conversation') : (existing?.title || autoTitle(messages) || 'New conversation'),
    created:     existing?.created || now,
    updated:     now,
    messages:    normalizeToolHistory(messages !== undefined ? messages : (existing?.messages || [])),
    totalTokens: totalTokens !== undefined ? totalTokens : (existing?.totalTokens || { input: 0, output: 0 }),
    starred:     starred !== undefined ? (starred === true || starred === 1) : (existing?.starred === true),
    folder:      folder !== undefined ? (typeof folder === 'string' ? folder : null) : (existing?.folder ?? null),
  };

  writeFileSync(convPath(project, convId), JSON.stringify(conv, null, 2), 'utf8');
  return conv;
}

/** Load a conversation by project + id. Returns null if not found or unreadable. */
export function loadConversation(project, id) {
  const p = convPath(project, id);
  if (!existsSync(p)) return null;
  try {
    return normalizeConversation(JSON.parse(readFileSync(p, 'utf8')));
  } catch {
    return null;
  }
}

/** List conversation summaries for a project, newest first. */
export function listConversations(project) {
  const dir = chatsDir(project);
  try {
    return readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try {
          const c = JSON.parse(readFileSync(join(dir, f), 'utf8'));
          const conv = normalizeConversation(c);
          return { id: conv.id, title: conv.title, updated: conv.updated, model: conv.model, provider: conv.provider, starred: conv.starred, folder: conv.folder };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  } catch {
    return [];
  }
}

// The /chats/:project REST routes served only the removed desktop chat panel
// (#8579). Old conversation files stay readable through listConversations and
// loadConversation for the orbit_chat_history MCP tool.
