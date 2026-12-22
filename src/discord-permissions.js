import { getSecret } from './vault.js';

const DISCORD_API = 'https://discord.com/api/v10';

const DISCORD_PERMISSION_BITS = {
  CREATE_INSTANT_INVITE: 1n << 0n,
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_AUDIT_LOG: 1n << 7n,
  PRIORITY_SPEAKER: 1n << 8n,
  STREAM: 1n << 9n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  SEND_TTS_MESSAGES: 1n << 12n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MENTION_EVERYONE: 1n << 17n,
  USE_EXTERNAL_EMOJIS: 1n << 18n,
  VIEW_GUILD_INSIGHTS: 1n << 19n,
  CONNECT: 1n << 20n,
  SPEAK: 1n << 21n,
  MUTE_MEMBERS: 1n << 22n,
  DEAFEN_MEMBERS: 1n << 23n,
  MOVE_MEMBERS: 1n << 24n,
  USE_VAD: 1n << 25n,
  CHANGE_NICKNAME: 1n << 26n,
  MANAGE_NICKNAMES: 1n << 27n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_WEBHOOKS: 1n << 29n,
  MANAGE_GUILD_EXPRESSIONS: 1n << 30n,
  USE_APPLICATION_COMMANDS: 1n << 31n,
  REQUEST_TO_SPEAK: 1n << 32n,
  MANAGE_EVENTS: 1n << 33n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  USE_EXTERNAL_STICKERS: 1n << 37n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  USE_EMBEDDED_ACTIVITIES: 1n << 39n,
  MODERATE_MEMBERS: 1n << 40n,
  VIEW_CREATOR_MONETIZATION_ANALYTICS: 1n << 41n,
  USE_SOUNDBOARD: 1n << 42n,
  CREATE_GUILD_EXPRESSIONS: 1n << 43n,
  CREATE_EVENTS: 1n << 44n,
  USE_EXTERNAL_SOUNDS: 1n << 45n,
  SEND_VOICE_MESSAGES: 1n << 46n,
  SEND_POLLS: 1n << 49n,
  USE_EXTERNAL_APPS: 1n << 50n,
};

function discordError(code, message, extra = {}) {
  return { error: true, code, message, ...extra };
}

function getDiscordBotToken() {
  const token = getSecret('orbit-discord.BOT_TOKEN', 'orbit')
    || getSecret('discord_bot_token', 'orbit')
    || getSecret('DISCORD_BOT_TOKEN', 'orbit');
  if (!token) throw discordError('NOT_CONFIGURED', 'Discord bot token not configured. Add "orbit-discord.BOT_TOKEN" or "discord_bot_token" to Orbit Vault.');
  return String(token).replace(/^Bot\s+/i, '').trim();
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function discordFetch(path, { method = 'GET', body, retryOnRateLimit = false } = {}) {
  const token = getDiscordBotToken();
  const request = async () => fetch(`${DISCORD_API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });

  let res = await request();
  let text = '';
  if (res.status === 429 && retryOnRateLimit) {
    text = await res.text().catch(() => '');
    let retryAfter = Number(res.headers.get('retry-after'));
    try {
      const parsed = text ? JSON.parse(text) : null;
      if (Number.isFinite(Number(parsed?.retry_after))) retryAfter = Number(parsed.retry_after);
    } catch { /* ignore malformed rate-limit body */ }
    if (Number.isFinite(retryAfter) && retryAfter >= 0) {
      await sleep(Math.min(Math.ceil(retryAfter * 1000), 60_000));
      res = await request();
      text = '';
    }
  }

  if (res.status === 204) return null;
  text = text || await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    throw discordError(
      res.status === 429 ? 'RATE_LIMITED' : 'DISCORD_ERROR',
      `Discord API error ${res.status}: ${data?.message || text || res.statusText}`,
      { status: res.status, discord: data || text || null },
    );
  }
  return data;
}

function normalizePermissionName(value) {
  return String(value || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toUpperCase();
}

function permissionsToBitfield(permissions, fieldName) {
  if (permissions === undefined || permissions === null) return undefined;
  const values = Array.isArray(permissions) ? permissions : [permissions];
  let bits = 0n;
  for (const value of values) {
    const name = normalizePermissionName(value);
    if (!name) continue;
    const bit = DISCORD_PERMISSION_BITS[name];
    if (bit === undefined) throw discordError('INVALID_PERMISSION', `Unknown Discord permission "${value}" in ${fieldName}.`);
    bits |= bit;
  }
  return bits.toString();
}

function resolveRoleName(roleMap, id) {
  return roleMap.get(String(id))?.name || null;
}

async function getChannel(channelId) {
  if (!channelId) throw discordError('INVALID_ARGUMENT', '"channel_id" is required.');
  return discordFetch(`/channels/${encodeURIComponent(channelId)}`);
}

export async function discordListRoles(guildId) {
  if (!guildId) throw discordError('INVALID_ARGUMENT', '"guild_id" is required.');
  const roles = await discordFetch(`/guilds/${encodeURIComponent(guildId)}/roles`);
  return {
    guild_id: String(guildId),
    roles: (Array.isArray(roles) ? roles : []).map(role => ({
      id: role.id,
      name: role.name,
      color: role.color,
      position: role.position,
      permissions: role.permissions,
    })),
  };
}

export async function discordGetChannelPermissions(channelId) {
  const channel = await getChannel(channelId);
  const guildId = channel?.guild_id;
  if (!guildId) throw discordError('NOT_GUILD_CHANNEL', 'Channel is not a guild channel or guild_id was not returned by Discord.');
  const { roles } = await discordListRoles(guildId);
  const roleMap = new Map(roles.map(role => [String(role.id), role]));
  const overwrites = Array.isArray(channel.permission_overwrites) ? channel.permission_overwrites : [];
  return {
    channel_id: String(channelId),
    guild_id: guildId,
    name: channel.name || null,
    parent_id: channel.parent_id || null,
    permission_overwrites: overwrites.map(overwrite => ({
      id: overwrite.id,
      type: overwrite.type,
      type_name: Number(overwrite.type) === 0 ? 'role' : 'member',
      role_name: Number(overwrite.type) === 0 ? resolveRoleName(roleMap, overwrite.id) : null,
      allow: overwrite.allow || '0',
      deny: overwrite.deny || '0',
    })),
  };
}

export async function discordSetChannelPermission(channelId, roleId, { allow, deny } = {}) {
  if (!channelId) throw discordError('INVALID_ARGUMENT', '"channel_id" is required.');
  if (!roleId) throw discordError('INVALID_ARGUMENT', '"role_id" is required.');
  const allowBits = permissionsToBitfield(allow, 'allow');
  const denyBits = permissionsToBitfield(deny, 'deny');
  if (allowBits === undefined && denyBits === undefined) {
    throw discordError('INVALID_ARGUMENT', 'At least one of "allow" or "deny" is required.');
  }
  const body = { type: 0 };
  if (allowBits !== undefined) body.allow = allowBits;
  if (denyBits !== undefined) body.deny = denyBits;
  await discordFetch(
    `/channels/${encodeURIComponent(channelId)}/permissions/${encodeURIComponent(roleId)}`,
    { method: 'PUT', body, retryOnRateLimit: true },
  );
  return { ok: true, channel_id: String(channelId), role_id: String(roleId), allow: body.allow ?? null, deny: body.deny ?? null };
}

export async function discordSyncCategory(categoryId) {
  if (!categoryId) throw discordError('INVALID_ARGUMENT', '"category_id" is required.');
  const category = await getChannel(categoryId);
  const guildId = category?.guild_id;
  if (!guildId) throw discordError('NOT_GUILD_CHANNEL', 'Category is not a guild channel or guild_id was not returned by Discord.');
  const categoryOverwrites = Array.isArray(category.permission_overwrites) ? category.permission_overwrites : [];
  const channels = await discordFetch(`/guilds/${encodeURIComponent(guildId)}/channels`);
  const children = (Array.isArray(channels) ? channels : []).filter(channel => String(channel.parent_id || '') === String(categoryId));
  const updated = [];
  const failed = [];

  for (const child of children) {
    try {
      for (const overwrite of categoryOverwrites) {
        await discordFetch(
          `/channels/${encodeURIComponent(child.id)}/permissions/${encodeURIComponent(overwrite.id)}`,
          {
            method: 'PUT',
            body: { type: Number(overwrite.type), allow: overwrite.allow || '0', deny: overwrite.deny || '0' },
            retryOnRateLimit: true,
          },
        );
      }
      updated.push({ channel_id: child.id, name: child.name || null, overwrites_copied: categoryOverwrites.length });
    } catch (err) {
      failed.push({ channel_id: child.id, name: child.name || null, error: err.message || String(err), code: err.code || null, status: err.status || null });
    }
  }

  return {
    ok: failed.length === 0,
    category_id: String(categoryId),
    guild_id: guildId,
    updated,
    failed,
  };
}
