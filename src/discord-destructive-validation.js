const DISCORD_DESTRUCTIVE_TOOLS = new Set([
  'discord_set_channel_permission',
  'discord_sync_category',
]);

function hasNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function getDiscordDestructiveArgumentError(name, args = {}) {
  args = args || {};
  if (!DISCORD_DESTRUCTIVE_TOOLS.has(name)) return null;

  if (name === 'discord_set_channel_permission') {
    if (!hasNonEmptyString(args.channel_id)) {
      return { code: 'INVALID_ARGUMENT', message: 'channel_id is required' };
    }
    if (!hasNonEmptyString(args.role_id)) {
      return { code: 'INVALID_ARGUMENT', message: 'role_id is required' };
    }
    if (args.allow == null && args.deny == null) {
      return { code: 'INVALID_ARGUMENT', message: 'At least one of allow or deny is required' };
    }
  }

  if (name === 'discord_sync_category' && !hasNonEmptyString(args.category_id)) {
    return { code: 'INVALID_ARGUMENT', message: 'category_id is required' };
  }

  return null;
}
