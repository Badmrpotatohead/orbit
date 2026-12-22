// src/plugins/discord-api.js
// HTTP API surface for the orbit-discord plugin panel (Prompt #2116).
//
// Eleven localhost-gated endpoints the Discord panel (Prompt 5b) calls to manage
// monitored channels, watch rules, the flagged-message digest, and the bot/
// webhook connection. They are registered by the plugin loader.
//
// The orbit-discord plugin ships in defaults/plugins/orbit-discord and is
// seeded into ~/.orbit/plugins/orbit-discord on first run when absent. These
// routes reach it the same way src/discord-digest.js does — by require()-ing
// the plugin's own modules, which share Node's module cache with the copy the
// plugin loader already loaded and activated. So:
//   - db.js getDb() hands back the SAME live SQLite connection the plugin's
//     polling loop uses (no second connection, no lock contention).
//   - index.js pluginTools.* handlers run against the plugin's authenticated
//     bot token (set during activate()).
//
// Failure posture: every handler degrades gracefully. A missing/disabled
// plugin yields empty results or a clear error — never a 500 stack trace and
// never a thrown exception that escapes the route.
//
// NOTE on `WHERE project='orbit-discord'`: the prompt spec describes the
// channels query with that clause, but monitored_channels has no `project`
// column — the entire plugin database belongs to orbit-discord, so every row
// IS an orbit-discord row. The clause is therefore a no-op and is omitted;
// the query returns all monitored_channels rows. (Assumption documented per
// CLAUDE.md ambiguity rule.)

import express from 'express';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { orbitDir } from '../paths.js';
import { getSecret } from '../vault.js';
import { log as orbitFileLog } from '../logger.js';
import { getLoadedPlugins } from './plugin-loader.js';
import { getPluginSecret } from './plugin-secrets.js';
import { collectShippedBuildNotes, advanceDigestWatermark, getDigestSettings, saveDigestSettings, formatBuildNotes, digestScorecardLines, recordDigestScorecardShown } from '../discord-build-digest.js';

const _require = createRequire(import.meta.url);

const DISCORD_API = 'https://discord.com/api/v10';
const PLUGIN_ID = 'orbit-discord';
const PLUGIN_DIR = join(orbitDir, 'plugins', PLUGIN_ID);
const PLUGIN_INDEX = join(PLUGIN_DIR, 'index.js');
const PLUGIN_DB_JS = join(PLUGIN_DIR, 'db.js');
let defaultChannelSeedStarted = false;

function log(msg) {
  try { orbitFileLog('[discord-api] ' + msg); } catch { /* ignore */ }
}

/**
 * The orbit-discord plugin's live SQLite handle (shared with the plugin's own
 * polling loop), or null when the plugin is not installed / the DB is down.
 */
function getPluginDb() {
  try {
    if (!existsSync(PLUGIN_DB_JS)) return null;
    const dbMod = _require(PLUGIN_DB_JS);
    let dbh = typeof dbMod.getDb === 'function' ? dbMod.getDb() : null;
    if (!dbh && typeof dbMod.initDb === 'function') {
      dbh = dbMod.initDb((m) => log('db: ' + m));
    }
    return dbh || null;
  } catch (err) {
    log('getPluginDb failed: ' + (err && err.message ? err.message : err));
    return null;
  }
}

/** The loaded orbit-discord plugin module (cached, already activated), or null. */
function getPluginModule() {
  try {
    if (!existsSync(PLUGIN_INDEX)) return null;
    return _require(PLUGIN_INDEX);
  } catch (err) {
    log('getPluginModule failed: ' + (err && err.message ? err.message : err));
    return null;
  }
}

/** Read the plugin's bot token from the vault (namespaced service name). */
function getBotToken() {
  return getPluginSecret(getSecret, PLUGIN_ID, 'BOT_TOKEN');
}

/** Read the plugin's webhook URL from the vault (namespaced service name). */
function getWebhookUrl() {
  return getPluginSecret(getSecret, PLUGIN_ID, 'WEBHOOK_URL');
}

function isDiscordPluginLoaded() {
  try {
    const plugins = getLoadedPlugins();
    return Array.isArray(plugins) && plugins.some((p) => p && p.id === PLUGIN_ID && p.status === 'loaded');
  } catch {
    return false;
  }
}

function seedDefaultChangelogChannelOnce(channelId) {
  if (defaultChannelSeedStarted) return;
  defaultChannelSeedStarted = true;
  setTimeout(() => {
    try {
      const dbh = getPluginDb();
      if (!dbh) return;
      const totalRow = dbh.prepare('SELECT COUNT(*) AS count FROM monitored_channels').get();
      const total = Number(totalRow && totalRow.count) || 0;
      if (total !== 0) return;
      if (!channelId) return;
      const existing = dbh
        .prepare('SELECT id FROM monitored_channels WHERE channel_id = ? LIMIT 1')
        .get(channelId);
      if (existing) return;
      dbh
        .prepare(
          'INSERT INTO monitored_channels ' +
          '(channel_id, channel_name, guild_name, poll_interval_minutes, enabled) ' +
          'VALUES (?, ?, ?, 15, 1)',
        )
        .run(channelId, '#changelog', 'The Queue');
      log('seeded default Discord monitored channel: The Queue #changelog');
    } catch (err) {
      log('default channel seed failed: ' + (err && err.message ? err.message : err));
    }
  }, 0);
}

// The release watcher uses this same installed-plugin bot credential path as
// discord_channels/discord_read; it intentionally does not fall back to a webhook.
export async function sendDiscordBotMessage({ channelId, content }) {
  const token = getBotToken();
  if (!token) throw new Error('Discord bot token is not configured');
  const response = await fetch(`${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST', headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  if (!response.ok) throw new Error(`Discord bot responded ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return response.json().catch(() => ({}));
}

function recapEmojiForColor(color) {
  const hex = String(color || '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(hex)) return '🔹';
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  if (r >= g && r >= b) return r > 180 && g > 110 ? '🟠' : '🔴';
  if (g >= r && g >= b) return g > 180 ? '🟢' : '🟩';
  if (b >= r && b >= g) return b > 180 ? '🔵' : '🟦';
  return '🔹';
}

function recapDateLabel(generatedAt) {
  const value = String(generatedAt || '').trim();
  if (value) return value.replace(/\s+at\s+.+$/i, '');
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date());
}

function buildRecapMessage(summary) {
  const data = summary && typeof summary === 'object' ? summary : {};
  const projects = Array.isArray(data.projects) ? data.projects : [];
  const total = Number.isFinite(Number(data.total)) ? Number(data.total) : 0;
  const lines = [];

  for (const project of projects) {
    const projectName = String(project?.projectName || project?.project || '').trim();
    if (!projectName) continue;
    const count = Number(project?.count || 0);
    const minPrompt = project?.minPrompt != null ? String(project.minPrompt).trim() : '';
    const maxPrompt = project?.maxPrompt != null ? String(project.maxPrompt).trim() : '';
    const range = minPrompt && maxPrompt
      ? (minPrompt === maxPrompt ? `(#${minPrompt})` : `(#${minPrompt} – #${maxPrompt})`)
      : '';
    const emoji = recapEmojiForColor(project?.color);
    lines.push(`${emoji} **${projectName}** — ${count} prompt${count === 1 ? '' : 's'}${range ? ` ${range}` : ''}`);
  }

  const dateLabel = recapDateLabel(data.generatedAt);
  return [
    `📊 **Orbit Daily Recap** — ${dateLabel}`,
    ...(lines.length ? [''] : []),
    ...lines,
    '',
    `**Total shipped: ${total} prompt${total === 1 ? '' : 's'}**`,
  ].join('\n');
}

/**
 * Register all eleven orbit-discord plugin API endpoints on the Express app.
 * Called once from the plugin loader's registerPluginRoutes().
 *
 * @param {object} host
 * @param {import('express').Express} host.app
 * @param {function} [host.requireLocalhost]  Localhost auth gate.
 */
export function registerDiscordApiRoutes(host) {
  if (!host || !host.app) {
    log('registerDiscordApiRoutes called without an Express app — skipping');
    return;
  }
  const { app } = host;

  // Match the loader's pattern: use requireLocalhost when present, fall back
  // to a pass-through only in tests where the gate is not wired.
  const guard = typeof host.requireLocalhost === 'function'
    ? host.requireLocalhost
    : (_req, _res, next) => next();

  const json = express.json();
  const base = `/api/plugins/${PLUGIN_ID}`;
  // Host owns the timer so the external plugin remains a transport concern.
  // A lightweight minute tick honours local wall-clock cadence; off is the default.
  let lastDigestSlot = '';
  const runBuildDigest = async ({ dryRun = false } = {}) => {
    const dbh = getPluginDb();
    if (!dbh) throw new Error('Discord plugin database unavailable');
    const collected = collectShippedBuildNotes(dbh);
    const scorecardLines = digestScorecardLines();
    const message = formatBuildNotes(collected.rows, scorecardLines);
    if (!message) return { ok: true, empty: true, message: null, count: 0 };
    if (!dryRun) {
      const webhookUrl = getWebhookUrl();
      if (!webhookUrl) throw new Error('No webhook URL configured');
      const sent = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: message }) });
      if (!sent.ok) throw new Error(`Webhook responded ${sent.status}`);
      advanceDigestWatermark(dbh, collected.rows);
      recordDigestScorecardShown(scorecardLines);
    }
    return { ok: true, message, count: collected.rows.length, watermark: collected.watermark };
  };
  setInterval(() => {
    try {
      const dbh = getPluginDb(); if (!dbh) return;
      const settings = getDigestSettings(dbh); if (settings.cadence === 'off') return;
      const now = new Date(); const local = now.toTimeString().slice(0, 5);
      const weeklyOk = settings.cadence !== 'weekly' || now.getDay() === 1;
      const slot = `${now.toDateString()}-${settings.localTime}`;
      if (weeklyOk && local === settings.localTime && lastDigestSlot !== slot) {
        lastDigestSlot = slot; runBuildDigest().catch((err) => log('scheduled digest failed: ' + err.message));
      }
    } catch (err) { log('scheduled digest tick failed: ' + err.message); }
  }, 60_000).unref?.();
  seedDefaultChangelogChannelOnce(host.config?.settings?.discord?.changelogChannelId);

  // ── 1. GET channels — every monitored_channels row ──────────────────────
  app.get(`${base}/channels`, guard, (_req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.json([]);
    try {
      const rows = dbh.prepare('SELECT * FROM monitored_channels ORDER BY id ASC').all();
      res.json(Array.isArray(rows) ? rows : []);
    } catch (err) {
      log('GET channels failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // Build-note settings and a no-post preview for the public changelog workflow.
  app.get(`${base}/build-digest`, guard, (_req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    res.json(getDigestSettings(dbh));
  });
  app.post(`${base}/build-digest`, guard, json, (req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    res.json(saveDigestSettings(dbh, req.body || {}));
  });
  app.post(`${base}/build-digest/dry-run`, guard, json, async (_req, res) => {
    try { res.json(await runBuildDigest({ dryRun: true })); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // ── 2. POST channels — register a channel via discord_monitor_add ───────
  app.post(`${base}/channels`, guard, json, async (req, res) => {
    const { channel_id, poll_interval_minutes } = req.body || {};
    if (!channel_id) return res.status(400).json({ error: 'channel_id is required' });

    const mod = getPluginModule();
    const handler = mod && mod.pluginTools
      && mod.pluginTools.discord_monitor_add
      && mod.pluginTools.discord_monitor_add.handler;
    if (typeof handler !== 'function') {
      return res.status(503).json({ error: 'Discord plugin not loaded' });
    }
    try {
      const result = await handler({
        channel_id: String(channel_id),
        poll_interval_minutes,
      });
      if (result && result.error) return res.status(400).json(result);
      res.json(result);
    } catch (err) {
      log('POST channels failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 3. DELETE channels/:channel_id — soft delete (enabled = 0) ──────────
  app.delete(`${base}/channels/:channel_id`, guard, (req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    try {
      const info = dbh
        .prepare('UPDATE monitored_channels SET enabled = 0 WHERE channel_id = ?')
        .run(String(req.params.channel_id));
      res.json({ ok: true, updated: Number(info && info.changes) || 0 });
    } catch (err) {
      log('DELETE channels failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 4. GET digest — flagged message_log rows, newest first ──────────────
  app.get(`${base}/digest`, guard, (_req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.json([]);
    try {
      const rows = dbh
        .prepare('SELECT * FROM message_log WHERE flagged = 1 ORDER BY id DESC')
        .all();
      res.json(Array.isArray(rows) ? rows : []);
    } catch (err) {
      log('GET digest failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 5. POST seen — mark message_log rows seen by message_id ─────────────
  app.post(`${base}/seen`, guard, json, (req, res) => {
    const ids = Array.isArray(req.body && req.body.message_ids)
      ? req.body.message_ids.map((id) => String(id)).filter(Boolean)
      : [];
    if (ids.length === 0) return res.json({ ok: true, updated: 0 });

    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    try {
      const placeholders = ids.map(() => '?').join(', ');
      const info = dbh
        .prepare(`UPDATE message_log SET seen = 1 WHERE message_id IN (${placeholders})`)
        .run(...ids);
      res.json({ ok: true, updated: Number(info && info.changes) || 0 });
    } catch (err) {
      log('POST seen failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 6. GET status — bot connection state ────────────────────────────────
  app.get(`${base}/status`, guard, async (_req, res) => {
    const token = getBotToken();
    if (!token) return res.json({ connected: false, username: null });
    try {
      const dRes = await fetch(`${DISCORD_API}/users/@me`, {
        headers: { Authorization: `Bot ${token}` },
      });
      if (dRes.status === 200) {
        const user = await dRes.json().catch(() => ({}));
        return res.json({
          connected: true,
          username: (user && user.username) || null,
        });
      }
      res.json({ connected: false, username: null });
    } catch (err) {
      log('GET status failed: ' + (err && err.message ? err.message : err));
      res.json({ connected: false, username: null });
    }
  });

  // ── 7. GET rules — every watch_rules row ────────────────────────────────
  app.get(`${base}/rules`, guard, (_req, res) => {
    const dbh = getPluginDb();
    if (!dbh) return res.json([]);
    try {
      const rows = dbh.prepare('SELECT * FROM watch_rules ORDER BY id ASC').all();
      res.json(Array.isArray(rows) ? rows : []);
    } catch (err) {
      log('GET rules failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 8. POST rules — insert a watch rule ─────────────────────────────────
  app.post(`${base}/rules`, guard, json, (req, res) => {
    const { type, value, priority, channel_id } = req.body || {};
    if (!type || value === undefined || value === null || value === '') {
      return res.status(400).json({ error: 'type and value are required' });
    }
    const pri = priority === 'high' || priority === 'low' ? priority : 'normal';

    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    try {
      const info = dbh
        .prepare(
          'INSERT INTO watch_rules (type, value, priority, channel_id, enabled) ' +
          'VALUES (?, ?, ?, ?, 1)',
        )
        .run(
          String(type),
          String(value),
          pri,
          channel_id ? String(channel_id) : null,
        );
      res.json({ ok: true, id: Number(info && info.lastInsertRowid) || null });
    } catch (err) {
      log('POST rules failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 9. DELETE rules/:id — remove a watch rule ───────────────────────────
  app.delete(`${base}/rules/:id`, guard, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid rule id' });

    const dbh = getPluginDb();
    if (!dbh) return res.status(503).json({ error: 'Discord plugin database unavailable' });
    try {
      const info = dbh.prepare('DELETE FROM watch_rules WHERE id = ?').run(id);
      res.json({ ok: true, deleted: Number(info && info.changes) || 0 });
    } catch (err) {
      log('DELETE rules failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 10. POST test-notify — fire a webhook test message ──────────────────
  app.post(`${base}/test-notify`, guard, json, async (_req, res) => {
    const webhookUrl = getWebhookUrl();
    if (!webhookUrl) return res.json({ error: 'No webhook URL configured' });
    try {
      const dRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '🧪 Test notification from Orbit' }),
      });
      if (!dRes || !dRes.ok) {
        return res.status(502).json({
          error: `Webhook responded ${dRes ? dRes.status : 'no response'}`,
        });
      }
      res.json({ ok: true });
    } catch (err) {
      log('POST test-notify failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 11. POST recap — send a rolling 24-hour summary to Discord ───────────
  app.post(`${base}/post-recap`, guard, json, async (req, res) => {
    if (!isDiscordPluginLoaded()) {
      return res.status(503).json({ error: 'Discord plugin not loaded' });
    }

    const webhookUrl = getWebhookUrl();
    if (!webhookUrl) return res.json({ error: 'No webhook URL configured' });

    try {
      const message = buildRecapMessage(req.body?.summary || req.body);
      if (!message) return res.status(400).json({ error: 'Invalid recap payload' });

      const dRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: message }),
      });
      if (!dRes || !dRes.ok) {
        const error = `Webhook responded ${dRes ? dRes.status : 'no response'}`;
        log('POST recap failed: ' + error);
        return res.status(502).json({ error });
      }

      res.json({ ok: true });
    } catch (err) {
      log('POST recap failed: ' + (err && err.message ? err.message : err));
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  log('registered 11 orbit-discord plugin API endpoints');
}

export default registerDiscordApiRoutes;
