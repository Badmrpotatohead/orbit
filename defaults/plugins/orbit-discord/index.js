// First-party orbit-discord plugin. Loaded from ~/.orbit/plugins/orbit-discord
// after the host seeds this bundled copy when that directory is absent.

const { initDb, getDb, closeDb } = require('./db');

const DISCORD_API = 'https://discord.com/api/v10';
const BOT_NOT_CONFIGURED = 'Bot token not configured. Add orbit-discord.BOT_TOKEN in Settings → Plugins → Discord.';

function parseFlagPriority(flagReason) {
  const match = String(flagReason || '').match(/priority:(high|normal|low)\b/i);
  return match ? match[1].toLowerCase() : 'normal';
}

function sinceCutoff(sinceHours) {
  const hours = Number(sinceHours);
  const windowHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  return new Date(Date.now() - windowHours * 3600 * 1000).toISOString();
}

function discordDigest({ since_hours = 24, channel_ids } = {}) {
  const db = getDb() || initDb();
  const cutoff = sinceCutoff(since_hours);
  const ids = Array.isArray(channel_ids) ? channel_ids.map(String).filter(Boolean) : null;
  let rows;
  if (ids && ids.length) {
    const placeholders = ids.map(() => '?').join(', ');
    rows = db.prepare(
      `SELECT m.message_id, m.channel_id, m.author_id, m.author_name, m.content,
              m.timestamp, m.flagged, m.flag_reason, m.seen,
              c.channel_name
       FROM message_log m
       LEFT JOIN monitored_channels c ON c.channel_id = m.channel_id
       WHERE m.flagged = 1 AND m.seen = 0 AND m.timestamp >= ?
         AND m.channel_id IN (${placeholders})
       ORDER BY m.timestamp ASC, m.id ASC`,
    ).all(cutoff, ...ids);
  } else {
    rows = db.prepare(
      `SELECT m.message_id, m.channel_id, m.author_id, m.author_name, m.content,
              m.timestamp, m.flagged, m.flag_reason, m.seen,
              c.channel_name
       FROM message_log m
       LEFT JOIN monitored_channels c ON c.channel_id = m.channel_id
       WHERE m.flagged = 1 AND m.seen = 0 AND m.timestamp >= ?
       ORDER BY m.timestamp ASC, m.id ASC`,
    ).all(cutoff);
  }

  const flagged = (rows || []).map((row) => ({
    message_id: row.message_id,
    channel_id: row.channel_id,
    channel_name: row.channel_name || null,
    author_id: row.author_id,
    author_name: row.author_name,
    content: row.content,
    timestamp: row.timestamp,
    priority: parseFlagPriority(row.flag_reason),
    flag_reason: row.flag_reason,
  }));
  const channels = new Set(flagged.map((row) => row.channel_id));
  const hours = Number(since_hours);
  const windowHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  const summary = `${flagged.length} flagged messages across ${channels.size} channel${channels.size === 1 ? '' : 's'} since ${windowHours}h ago`;
  return { empty: flagged.length === 0, flagged, summary };
}

function markDigestSeen(messageIds) {
  const db = getDb() || initDb();
  const ids = (Array.isArray(messageIds) ? messageIds : []).map(String).filter(Boolean);
  if (!ids.length) return { updated: 0 };
  const placeholders = ids.map(() => '?').join(', ');
  const info = db.prepare(`UPDATE message_log SET seen = 1 WHERE message_id IN (${placeholders})`).run(...ids);
  return { updated: Number(info && info.changes) || 0 };
}

function matchWatchRules(content, authorId, rules, projectHints) {
  const text = String(content || '');
  const folded = text.toLowerCase().replace(/[-_\s]+/g, '');
  for (const rule of rules) {
    if (!rule || Number(rule.enabled) === 0) continue;
    const type = String(rule.type || '');
    const value = String(rule.value || '');
    let matched = false;
    if (type === 'keyword' && value && text.toLowerCase().includes(value.toLowerCase())) matched = true;
    if (type === 'user_id' && value && String(authorId || '') === value) matched = true;
    if (type === 'project_name' && value) {
      const needle = value.toLowerCase().replace(/[-_\s]+/g, '');
      if (needle && folded.includes(needle)) matched = true;
    }
    if (matched) {
      const priority = rule.priority === 'high' || rule.priority === 'low' ? rule.priority : 'normal';
      return { priority, reason: `priority:${priority}|reason:${type}:${value}` };
    }
  }
  for (const hint of projectHints || []) {
    const needle = String(hint || '').toLowerCase().replace(/[-_\s]+/g, '');
    if (needle && folded.includes(needle)) {
      return { priority: 'normal', reason: `priority:normal|reason:project_name:${hint}` };
    }
  }
  return null;
}

async function discordGet(path, token) {
  const res = await fetch(`${DISCORD_API}${path}`, {
    headers: { Authorization: `Bot ${token}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body && body.message ? body.message : `Discord responded ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

const pluginTools = {
  discord_send: {
    name: 'discord_send',
    description: 'Post a message to a Discord channel via bot token or the configured webhook.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'Discord channel snowflake. Optional when a webhook is configured.' },
        message: { type: 'string', description: 'Plain text message.' },
      },
      required: ['message'],
    },
    async handler(args, api) {
      const message = String(args?.message || '');
      if (!message) return { error: 'message is required' };
      const token = api.getSecret('BOT_TOKEN');
      const channelId = args?.channel_id ? String(args.channel_id) : '';
      if (token && channelId) {
        const res = await fetch(`${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: message }),
        });
        if (!res.ok) return { error: `Discord bot responded ${res.status}` };
        const body = await res.json().catch(() => ({}));
        return { message_id: body.id || null, channel_id: channelId, timestamp: body.timestamp || null };
      }
      const webhook = api.getSecret('WEBHOOK_URL');
      if (!webhook) return { error: 'No bot token + channel_id or webhook URL configured.' };
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: message }),
      });
      if (!res.ok) return { error: `Webhook responded ${res.status}` };
      return { ok: true, via: 'webhook' };
    },
  },
  discord_read: {
    name: 'discord_read',
    description: 'Fetch recent messages from a Discord channel the bot can read.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string' },
        limit: { type: 'number' },
        before: { type: 'string' },
      },
      required: ['channel_id'],
    },
    async handler(args, api) {
      const token = api.getSecret('BOT_TOKEN');
      if (!token) return { error: BOT_NOT_CONFIGURED };
      const channelId = String(args?.channel_id || '');
      if (!channelId) return { error: 'channel_id is required' };
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20));
      let path = `/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`;
      if (args?.before) path += `&before=${encodeURIComponent(String(args.before))}`;
      try {
        const messages = await discordGet(path, token);
        return (Array.isArray(messages) ? messages : []).map((msg) => ({
          id: msg.id,
          author: msg.author ? (msg.author.global_name || msg.author.username) : null,
          content: msg.content,
          timestamp: msg.timestamp,
          attachments: Array.isArray(msg.attachments) ? msg.attachments.map((a) => ({ id: a.id, filename: a.filename, url: a.url })) : [],
          reactions: Array.isArray(msg.reactions) ? msg.reactions.map((r) => ({ emoji: r.emoji && r.emoji.name, count: r.count })) : [],
        }));
      } catch (err) {
        return { error: err.message };
      }
    },
  },
  discord_channels: {
    name: 'discord_channels',
    description: 'List Discord text channels the bot can see.',
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: { type: 'string' },
      },
      required: [],
    },
    async handler(args, api) {
      const token = api.getSecret('BOT_TOKEN');
      if (!token) return { error: BOT_NOT_CONFIGURED };
      try {
        const guilds = await discordGet('/users/@me/guilds', token);
        const wanted = args?.guild_id ? [String(args.guild_id)] : (guilds || []).map((g) => g.id);
        const names = new Map((guilds || []).map((g) => [g.id, g.name]));
        const out = [];
        for (const guildId of wanted) {
          const channels = await discordGet(`/guilds/${encodeURIComponent(guildId)}/channels`, token);
          for (const ch of channels || []) {
            if (ch.type !== 0 && ch.type !== 5) continue;
            out.push({
              id: ch.id,
              name: ch.name,
              guild_id: guildId,
              guild_name: names.get(guildId) || null,
              type: ch.type,
              topic: ch.topic || null,
            });
          }
        }
        return out;
      } catch (err) {
        return { error: err.message };
      }
    },
  },
  discord_monitor_add: {
    name: 'discord_monitor_add',
    description: 'Register a Discord channel for monitoring after verifying the bot can read it.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string' },
        poll_interval_minutes: { type: 'number' },
      },
      required: ['channel_id'],
    },
    async handler(args, api) {
      const token = api.getSecret('BOT_TOKEN');
      if (!token) return { error: BOT_NOT_CONFIGURED };
      const channelId = String(args?.channel_id || '');
      if (!channelId) return { error: 'channel_id is required' };
      const interval = Math.max(1, Number(args?.poll_interval_minutes) || 15);
      try {
        const channel = await discordGet(`/channels/${encodeURIComponent(channelId)}`, token);
        const db = getDb() || initDb();
        const existing = db.prepare('SELECT id FROM monitored_channels WHERE channel_id = ? LIMIT 1').get(channelId);
        if (existing) {
          db.prepare(
            'UPDATE monitored_channels SET enabled = 1, poll_interval_minutes = ?, channel_name = ? WHERE channel_id = ?',
          ).run(interval, channel.name || null, channelId);
        } else {
          db.prepare(
            'INSERT INTO monitored_channels (channel_id, channel_name, guild_name, poll_interval_minutes, enabled) VALUES (?, ?, ?, ?, 1)',
          ).run(channelId, channel.name || null, null, interval);
        }
        return { ok: true, channel_id: channelId, channel_name: channel.name || null, poll_interval_minutes: interval };
      } catch (err) {
        return { error: err.message };
      }
    },
  },
  discord_digest: {
    name: 'discord_digest',
    description: 'Return unseen flagged Discord messages for the Apollo digest.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_ids: { type: 'array', items: { type: 'string' } },
        since_hours: { type: 'number' },
      },
      required: [],
    },
    async handler(args) {
      return discordDigest({
        since_hours: args?.since_hours,
        channel_ids: args?.channel_ids,
      });
    },
  },
};

function seedProjectRules(api) {
  const db = getDb() || initDb();
  let projects = [];
  try { projects = api.getProjects() || []; } catch { projects = []; }
  const insert = db.prepare(
    'INSERT INTO watch_rules (type, value, priority, channel_id, enabled) VALUES (?, ?, ?, ?, 1)',
  );
  const existing = db.prepare("SELECT value FROM watch_rules WHERE type = 'project_name'").all();
  const have = new Set((existing || []).map((row) => String(row.value)));
  for (const project of projects) {
    const value = project.slug || project.name;
    if (!value || have.has(value)) continue;
    insert.run('project_name', value, 'normal', null);
    have.add(value);
  }
}

function bindToolApi(api) {
  for (const def of Object.values(pluginTools)) {
    if (typeof def.handler !== 'function' || def._bound) continue;
    const original = def.handler;
    def.handler = (args) => original(args, api);
    def._bound = true;
  }
}

async function postWebhook(api, content) {
  const webhook = api.getSecret('WEBHOOK_URL');
  if (!webhook) return;
  try {
    await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  } catch (err) {
    api.log(`webhook post failed: ${err.message}`);
  }
}

function startPollLoop(api) {
  const tick = async () => {
    const token = api.getSecret('BOT_TOKEN');
    if (!token) return;
    const db = getDb();
    if (!db) return;
    const channels = db.prepare('SELECT * FROM monitored_channels WHERE enabled = 1').all();
    const rules = db.prepare('SELECT * FROM watch_rules WHERE enabled = 1').all();
    let projects = [];
    try { projects = (api.getProjects() || []).map((p) => p.slug || p.name).filter(Boolean); } catch { projects = []; }
    for (const channel of channels || []) {
      try {
        let path = `/channels/${encodeURIComponent(channel.channel_id)}/messages?limit=50`;
        if (channel.last_seen_message_id) path += `&after=${encodeURIComponent(channel.last_seen_message_id)}`;
        const messages = await discordGet(path, token);
        const ordered = [...(messages || [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const insert = db.prepare(
          'INSERT OR IGNORE INTO message_log (message_id, channel_id, author_id, author_name, content, timestamp, flagged, flag_reason, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
        );
        let newest = channel.last_seen_message_id;
        for (const msg of ordered) {
          newest = msg.id;
          const hit = matchWatchRules(msg.content, msg.author && msg.author.id, rules, projects);
          if (!hit) continue;
          insert.run(
            msg.id,
            channel.channel_id,
            msg.author ? msg.author.id : null,
            msg.author ? (msg.author.global_name || msg.author.username) : null,
            msg.content || '',
            msg.timestamp || new Date().toISOString(),
            1,
            hit.reason,
          );
          if (hit.priority === 'high') {
            const who = msg.author ? (msg.author.global_name || msg.author.username) : 'someone';
            api.showToast(`${who} in #${channel.channel_name || channel.channel_id}`, 'warning');
          }
        }
        if (newest && newest !== channel.last_seen_message_id) {
          db.prepare('UPDATE monitored_channels SET last_seen_message_id = ? WHERE id = ?').run(newest, channel.id);
        }
      } catch (err) {
        api.log(`poll ${channel.channel_id} failed: ${err.message}`);
      }
    }
  };
  const timer = setInterval(() => { tick().catch((err) => api.log(`poll loop failed: ${err.message}`)); }, 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  tick().catch((err) => api.log(`initial poll failed: ${err.message}`));
}

function activate(api) {
  initDb((msg) => api.log(msg));
  bindToolApi(api);
  seedProjectRules(api);

  const token = api.getSecret('BOT_TOKEN');
  if (token) {
    discordGet('/users/@me', token).then((user) => {
      api.log(`bot authenticated as ${user.username || user.id}`);
    }).catch((err) => {
      api.log(`bot auth failed: ${err.message}`);
    });
  } else {
    api.log('no BOT_TOKEN configured — outbound webhook and digest still work');
  }

  api.onEvent('prompt:completed', (payload) => {
    const project = payload && payload.project ? payload.project : 'project';
    const number = payload && payload.number != null ? `#${payload.number}` : '';
    const desc = payload && payload.description ? payload.description : '';
    const commit = payload && payload.commit ? ` (commit ${String(payload.commit).slice(0, 7)})` : '';
    postWebhook(api, `✅ [${project}] ${number} shipped — ${desc}${commit}`.trim());
  });
  api.onEvent('sandbox:promoted', (payload) => {
    const project = payload && payload.project ? payload.project : 'project';
    const name = payload && payload.name ? payload.name : 'session';
    postWebhook(api, `🚀 [${project}] Sandbox session "${name}" promoted to main`);
  });

  startPollLoop(api);
}

module.exports = activate;
module.exports.activate = activate;
module.exports.pluginTools = pluginTools;
module.exports._internal = { discordDigest, markDigestSeen, parseFlagPriority, closeDb };
