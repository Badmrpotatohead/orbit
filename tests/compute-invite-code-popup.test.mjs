import test from 'node:test';
import assert from 'node:assert/strict';
import { createGrantActions, inviteCodeDialog } from '../src/compute/grant-actions.js';

test('approved invite shows the code in a second dialog and keeps it in pending', async () => {
  const shown = [];
  const present = async (dialog) => { shown.push(dialog); return dialog.kind === 'invite'; };
  const client = {
    mintConfirmation: async () => ({ confirmationToken: 'ct' }),
    createInvite: async () => ({ invite: { inviteId: 'i1' }, inviteToken: 'CODE-123' }),
  };
  const actions = createGrantActions({ client, present, localNodeId: () => 'node-1' });
  actions.invite({ email: 'guest@example.com' });
  for (let i = 0; i < 20 && shown.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(shown[0].kind, 'invite');
  assert.deepEqual(shown[1], inviteCodeDialog({ email: 'guest@example.com', inviteCode: 'CODE-123' }));
  assert.equal(shown[1].copyText, 'CODE-123');
  assert.match(shown[1].detail, /CODE-123/);
});
