import { createHash, randomUUID } from 'node:crypto';
import { getDatabase } from './db-driver.js';

export const MOBILE_PUSH_MAX_SUBSCRIPTIONS = 25;

const CATEGORY_COLUMNS = Object.freeze({
  prompt_completed: 'prompt_completed_enabled',
  diary_update: 'diary_update_enabled',
  queue_update: 'queue_update_enabled',
});

export const MOBILE_PUSH_CATEGORIES = Object.freeze(Object.keys(CATEGORY_COLUMNS));

function endpointHash(endpoint) {
  return createHash('sha256').update(endpoint).digest('hex');
}

function preferencesFromRow(row) {
  return {
    prompt_completed: !!row.prompt_completed_enabled,
    diary_update: !!row.diary_update_enabled,
    queue_update: !!row.queue_update_enabled,
  };
}

function publicSubscription(row) {
  if (!row) return null;
  return {
    id: row.id,
    preferences: preferencesFromRow(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSuccessAt: row.last_success_at || null,
    lastErrorCode: row.last_error_code || null,
    failureCount: Number(row.failure_count || 0),
  };
}

export class MobilePushSubscriptionStore {
  constructor({ dbPath, db = null, maxSubscriptions = MOBILE_PUSH_MAX_SUBSCRIPTIONS, now = () => new Date().toISOString() } = {}) {
    if (!db && !dbPath) throw new Error('MobilePushSubscriptionStore requires dbPath or db.');
    this.db = db || getDatabase(dbPath);
    this.ownsDb = !db;
    this.maxSubscriptions = maxSubscriptions;
    this.now = now;
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_push_subscriptions (
        id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        endpoint_hash TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        owner_node TEXT NOT NULL,
        prompt_completed_enabled INTEGER NOT NULL DEFAULT 1,
        diary_update_enabled INTEGER NOT NULL DEFAULT 1,
        queue_update_enabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_success_at TEXT,
        last_error_code TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  close() {
    if (this.ownsDb) this.db.close();
  }

  register({ endpoint, p256dh, auth, ownerNode, preferences }) {
    const hash = endpointHash(endpoint);
    const now = this.now();
    const transaction = this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM mobile_push_subscriptions WHERE endpoint_hash = ?').get(hash);
      if (existing && existing.owner_node !== ownerNode) {
        const error = new Error('This push endpoint belongs to another Orbit node.');
        error.code = 'ENDPOINT_OWNED_BY_ANOTHER_NODE';
        throw error;
      }

      if (!existing) {
        const count = Number(this.db.prepare('SELECT COUNT(*) AS count FROM mobile_push_subscriptions WHERE owner_node = ?').get(ownerNode)?.count || 0);
        if (count >= this.maxSubscriptions) {
          const error = new Error(`This Orbit installation has reached its ${this.maxSubscriptions}-device push subscription limit.`);
          error.code = 'SUBSCRIPTION_LIMIT_REACHED';
          throw error;
        }
        const id = randomUUID();
        this.db.prepare(`
          INSERT INTO mobile_push_subscriptions (
            id, endpoint, endpoint_hash, p256dh, auth, owner_node,
            prompt_completed_enabled, diary_update_enabled, queue_update_enabled,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, endpoint, hash, p256dh, auth, ownerNode,
          preferences.prompt_completed ? 1 : 0,
          preferences.diary_update ? 1 : 0,
          preferences.queue_update ? 1 : 0,
          now, now,
        );
        return this.db.prepare('SELECT * FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?').get(id, ownerNode);
      }

      this.db.prepare(`
        UPDATE mobile_push_subscriptions
        SET endpoint = ?, p256dh = ?, auth = ?,
            prompt_completed_enabled = ?, diary_update_enabled = ?, queue_update_enabled = ?,
            updated_at = ?, last_error_code = NULL, failure_count = 0
        WHERE id = ? AND owner_node = ?
      `).run(
        endpoint, p256dh, auth,
        preferences.prompt_completed ? 1 : 0,
        preferences.diary_update ? 1 : 0,
        preferences.queue_update ? 1 : 0,
        now, existing.id, ownerNode,
      );
      return this.db.prepare('SELECT * FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?').get(existing.id, ownerNode);
    });

    const row = transaction();
    return publicSubscription(row);
  }

  getOwned(id, ownerNode) {
    const row = this.db.prepare('SELECT * FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?').get(id, ownerNode);
    return publicSubscription(row);
  }

  updatePreferences(id, ownerNode, preferences) {
    const current = this.db.prepare('SELECT * FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?').get(id, ownerNode);
    if (!current) return null;
    const next = { ...preferencesFromRow(current), ...preferences };
    this.db.prepare(`
      UPDATE mobile_push_subscriptions
      SET prompt_completed_enabled = ?, diary_update_enabled = ?, queue_update_enabled = ?, updated_at = ?
      WHERE id = ? AND owner_node = ?
    `).run(
      next.prompt_completed ? 1 : 0,
      next.diary_update ? 1 : 0,
      next.queue_update ? 1 : 0,
      this.now(), id, ownerNode,
    );
    return this.getOwned(id, ownerNode);
  }

  deleteOwned(id, ownerNode) {
    return this.db.prepare('DELETE FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?').run(id, ownerNode).changes === 1;
  }

  isCategoryEnabled(id, ownerNode, category) {
    const column = CATEGORY_COLUMNS[category];
    if (!column) return false;
    const row = this.db.prepare(`SELECT ${column} AS enabled FROM mobile_push_subscriptions WHERE id = ? AND owner_node = ?`).get(id, ownerNode);
    return row ? !!row.enabled : false;
  }

  listEnabled(category, ownerNode, { subscriptionId = null } = {}) {
    const column = CATEGORY_COLUMNS[category];
    if (!column) throw new Error(`Unknown push category '${category}'.`);
    const sql = `
      SELECT id, endpoint, p256dh, auth
      FROM mobile_push_subscriptions
      WHERE owner_node = ? AND ${column} = 1${subscriptionId ? ' AND id = ?' : ''}
      ORDER BY created_at ASC
      LIMIT ?
    `;
    const params = subscriptionId
      ? [ownerNode, subscriptionId, this.maxSubscriptions]
      : [ownerNode, this.maxSubscriptions];
    return this.db.prepare(sql).all(...params);
  }

  markSuccess(id, ownerNode) {
    this.db.prepare(`
      UPDATE mobile_push_subscriptions
      SET last_success_at = ?, last_error_code = NULL, failure_count = 0, updated_at = ?
      WHERE id = ? AND owner_node = ?
    `).run(this.now(), this.now(), id, ownerNode);
  }

  markFailure(id, ownerNode, errorCode) {
    this.db.prepare(`
      UPDATE mobile_push_subscriptions
      SET last_error_code = ?, failure_count = failure_count + 1, updated_at = ?
      WHERE id = ? AND owner_node = ?
    `).run(String(errorCode || 'SEND_FAILED').slice(0, 80), this.now(), id, ownerNode);
  }
}

export function mobilePushCategoryColumn(category) {
  return CATEGORY_COLUMNS[category] || null;
}
