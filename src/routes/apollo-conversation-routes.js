import { normalizeToolHistory } from '../tool-result-provenance.js';

const APOLLO_GENERATED_TITLE_PLACEHOLDER = 'New conversation';

const APOLLO_CONVERSATION_ROW_SQL = `
  SELECT id, title, created_at, updated_at, project_slug, folder_id, starred,
         sidebar_group, sidebar_order, sidebar_archived, messages, context_tokens,
         handoff_parent_id, onboarding_session_id, artifacts
    FROM apollo_conversations
   WHERE id = ? AND retired_at IS NULL
`;

function parseStoredMessages(value) {
  if (value == null || value === '') return { messages: [], corruption: null };
  try {
    const messages = JSON.parse(value);
    if (Array.isArray(messages)) return { messages: normalizeToolHistory(messages), corruption: null };
    return {
      messages: null,
      corruption: {
        code: 'CORRUPT_CONVERSATION_MESSAGES',
        field: 'messages',
        reason: 'not_array',
      },
    };
  } catch {
    return {
      messages: null,
      corruption: {
        code: 'CORRUPT_CONVERSATION_MESSAGES',
        field: 'messages',
        reason: 'malformed_json',
      },
    };
  }
}

function parseConversationJson(row) {
  if (!row) return row;
  const parsed = { ...row };
  const storedMessages = parseStoredMessages(parsed.messages);
  parsed.messages = storedMessages.messages;
  if (storedMessages.corruption) parsed.storage_corruption = storedMessages.corruption;
  try { parsed.artifacts = JSON.parse(parsed.artifacts || '[]'); }
  catch { parsed.artifacts = []; }
  if (!Array.isArray(parsed.artifacts)) parsed.artifacts = [];
  return parsed;
}

function readConversation(db, id) {
  return parseConversationJson(db.prepare(APOLLO_CONVERSATION_ROW_SQL).get(id));
}

function staleConversation(res, row, code = 'STALE_CONVERSATION') {
  return res.status(409).json({
    error: code === 'STALE_TITLE_GENERATION'
      ? 'Conversation title changed before generation completed.'
      : 'Conversation changed on another device.',
    code,
    ...(row || {}),
  });
}

export function isApolloGeneratedTitleEligible(title) {
  return String(title || '').trim().toLowerCase() === APOLLO_GENERATED_TITLE_PLACEHOLDER.toLowerCase();
}

/** Chat title from the first few words of the first message — no model call. */
export function plainChatTitle(firstMessage) {
  const truncated = String(firstMessage || '').slice(0, 200);
  return truncated.slice(0, 40).trim() + (truncated.length > 40 ? '…' : '');
}

export function mountApolloConversationReadRoute({ app, getDb }) {
  app.get('/apollo/conversations/:id', (req, res) => {
    const row = readConversation(getDb(), req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    return res.json(row);
  });
}

/**
 * Mount the Apollo mutation handlers that share title/revision authority.
 * `json` is injected from Express so deterministic tests can invoke the exact
 * production handlers with an isolated SQLite fixture.
 */
export function mountApolloConversationMutationRoutes({
  app,
  json,
  getDb,
  now = Date.now,
}) {
  // Callers that supply updated_at get compare-and-swap at the UPDATE itself;
  // callers that omit it retain the existing mobile/API compatibility contract.
  app.patch('/apollo/conversations/:id', json({ limit: '10mb' }), (req, res) => {
    const ALLOWED = ['title', 'messages', 'folder_id', 'starred', 'sidebar_group', 'sidebar_order', 'sidebar_archived',
                     'context_tokens', 'handoff_parent_id', 'artifacts'];
    const body = req.body || {};
    const db = getDb();
    const current = db.prepare(
      'SELECT id, updated_at FROM apollo_conversations WHERE id = ? AND retired_at IS NULL'
    ).get(req.params.id);
    if (!current) return res.status(404).json({ error: 'Not found' });

    const expectedUpdatedAt = body.updated_at ?? body.updatedAt;
    if (expectedUpdatedAt != null && Number(expectedUpdatedAt) !== Number(current.updated_at)) {
      return staleConversation(res, readConversation(db, req.params.id));
    }

    const updates = {};
    for (const key of ALLOWED) {
      if (key in body) updates[key] = body[key];
    }
    if (Object.keys(updates).length === 0)
      return res.status(400).json({ error: 'No valid fields to update' });

    if ('messages' in updates && !Array.isArray(updates.messages)) {
      return res.status(400).json({
        error: 'messages must be an array',
        code: 'INVALID_CONVERSATION_MESSAGES',
      });
    }
    if ('messages' in updates)
      updates.messages = JSON.stringify(normalizeToolHistory(updates.messages));
    if ('artifacts' in updates)
      updates.artifacts = JSON.stringify(Array.isArray(updates.artifacts) ? updates.artifacts : []);
    updates.updated_at = Math.max(now(), Number(current.updated_at) + 1);

    const sets = Object.keys(updates).map(key => `${key} = ?`).join(', ');
    const values = [...Object.values(updates), req.params.id];
    const cas = expectedUpdatedAt != null ? ' AND updated_at = ?' : '';
    if (expectedUpdatedAt != null) values.push(Number(expectedUpdatedAt));
    const result = db.prepare(
      `UPDATE apollo_conversations SET ${sets} WHERE id = ? AND retired_at IS NULL${cas}`
    ).run(...values);

    if (result.changes === 0) {
      const latest = readConversation(db, req.params.id);
      if (!latest) return res.status(404).json({ error: 'Not found' });
      if (expectedUpdatedAt != null) return staleConversation(res, latest);
      return res.status(404).json({ error: 'Not found' });
    }

    res.json({ ok: true, ...readConversation(db, req.params.id) });
  });

  // The generated title is published only if the exact starting title and
  // revision are still current after the deferred model call completes.
  app.post('/apollo/conversations/:id/title', json({ limit: '1mb' }), async (req, res) => {
    const {
      first_message: firstMessage,
      expected_title: expectedTitleInput,
      expected_updated_at: expectedUpdatedAtInput,
    } = req.body || {};
    if (!firstMessage)
      return res.status(400).json({ error: 'first_message required' });

    const db = getDb();
    const starting = readConversation(db, req.params.id);
    if (!starting) return res.status(404).json({ error: 'Not found' });

    // Older clients did not send the snapshot. Deriving it here preserves that
    // API while still fencing any write that races the model call.
    const expectedTitle = expectedTitleInput == null ? starting.title : String(expectedTitleInput);
    const expectedUpdatedAt = expectedUpdatedAtInput == null
      ? Number(starting.updated_at)
      : Number(expectedUpdatedAtInput);
    if (expectedTitle !== starting.title || expectedUpdatedAt !== Number(starting.updated_at)) {
      return staleConversation(res, starting, 'STALE_TITLE_GENERATION');
    }
    if (!isApolloGeneratedTitleEligible(starting.title)) {
      return staleConversation(res, starting, 'STALE_TITLE_GENERATION');
    }

    const title = plainChatTitle(firstMessage);

    const updatedAt = Math.max(now(), expectedUpdatedAt + 1);
    const result = db.prepare(`
      UPDATE apollo_conversations
         SET title = ?, updated_at = ?
       WHERE id = ? AND retired_at IS NULL AND title = ? AND updated_at = ?
    `).run(title, updatedAt, req.params.id, expectedTitle, expectedUpdatedAt);
    if (result.changes === 0) {
      const latest = readConversation(db, req.params.id);
      if (!latest) return res.status(404).json({ error: 'Not found' });
      return staleConversation(res, latest, 'STALE_TITLE_GENERATION');
    }

    res.json(readConversation(db, req.params.id));
  });
}
