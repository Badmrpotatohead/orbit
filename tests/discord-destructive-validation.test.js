import test from 'node:test';
import assert from 'node:assert/strict';

import { getDiscordDestructiveArgumentError } from '../src/discord-destructive-validation.js';
import { isTerminalMcpToolError } from '../src/relay-client.js';
import { ORBIT_TOOL_DEFS } from '../src/tools.js';

test('Discord destructive arguments reject empty IDs and missing permission changes', () => {
  assert.deepEqual(
    getDiscordDestructiveArgumentError('discord_set_channel_permission', {
      channel_id: '', role_id: '', allow: null, deny: null,
    }),
    { code: 'INVALID_ARGUMENT', message: 'channel_id is required' },
  );
  assert.deepEqual(
    getDiscordDestructiveArgumentError('discord_set_channel_permission', {
      channel_id: '123', role_id: '456', allow: null, deny: null,
    }),
    { code: 'INVALID_ARGUMENT', message: 'At least one of allow or deny is required' },
  );
  assert.deepEqual(
    getDiscordDestructiveArgumentError('discord_sync_category', { category_id: '' }),
    { code: 'INVALID_ARGUMENT', message: 'category_id is required' },
  );
  assert.deepEqual(
    getDiscordDestructiveArgumentError('discord_sync_category', null),
    { code: 'INVALID_ARGUMENT', message: 'category_id is required' },
  );
  assert.equal(getDiscordDestructiveArgumentError('discord_set_channel_permission', {
    channel_id: '123', role_id: '456', allow: 'SEND_MESSAGES', deny: null,
  }), null);
});

test('Discord validation errors are terminal only for the two destructive Discord tools', () => {
  const error = { error: true, code: 'INVALID_ARGUMENT', terminal: true };
  assert.equal(isTerminalMcpToolError('discord_set_channel_permission', error), true);
  assert.equal(isTerminalMcpToolError('discord_sync_category', error), true);
  assert.equal(isTerminalMcpToolError('orbit_delete_file', error), false);
  assert.equal(isTerminalMcpToolError('discord_set_channel_permission', { ...error, terminal: false }), false);
});

test('Discord tool schemas require non-empty IDs', () => {
  const schemas = new Map(ORBIT_TOOL_DEFS.filter(tool => tool.name.startsWith('discord_')).map(tool => [tool.name, tool]));
  assert.equal(schemas.get('discord_set_channel_permission').inputSchema.properties.channel_id.minLength, 1);
  assert.equal(schemas.get('discord_set_channel_permission').inputSchema.properties.role_id.minLength, 1);
  assert.equal(schemas.get('discord_sync_category').inputSchema.properties.category_id.minLength, 1);
});
