// ============================================================
// Orbit — Apollo Context Storage tests (Phase 1d)
// ============================================================
// Run via: node --test src/apollo/context-storage.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { apolloAls, withApolloContext, getCurrentApolloContext } from './context-storage.js';

test('getCurrentApolloContext() returns null outside any scope', () => {
  assert.strictEqual(getCurrentApolloContext(), null);
});

test('inside withApolloContext, getCurrentApolloContext() returns scope IDs', async () => {
  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {
    const ctx = getCurrentApolloContext();
    assert.deepStrictEqual(ctx, { conversationId: 'c1', turnId: 't1' });
  });
});

test('after callback returns, getCurrentApolloContext() returns null again', async () => {
  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {});
  assert.strictEqual(getCurrentApolloContext(), null);
});

test('nested scopes: inner overrides, outer restores on exit', async () => {
  await withApolloContext({ conversationId: 'outer', turnId: 'to' }, async () => {
    assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'outer', turnId: 'to' });
    await withApolloContext({ conversationId: 'inner', turnId: 'ti' }, async () => {
      assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'inner', turnId: 'ti' });
    });
    assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'outer', turnId: 'to' });
  });
});

test('async re-entrant: context persists across multiple awaits', async () => {
  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {
    assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'c1', turnId: 't1' });
    await new Promise(r => setTimeout(r, 10));
    assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'c1', turnId: 't1' });
    await new Promise(r => setTimeout(r, 10));
    assert.deepStrictEqual(getCurrentApolloContext(), { conversationId: 'c1', turnId: 't1' });
  });
});

test('missing conversationId throws TypeError', () => {
  assert.throws(() => withApolloContext({ turnId: 't1' }, () => {}), TypeError);
  assert.throws(() => withApolloContext({ conversationId: '', turnId: 't1' }, () => {}), TypeError);
});

test('missing turnId throws TypeError', () => {
  assert.throws(() => withApolloContext({ conversationId: 'c1' }, () => {}), TypeError);
  assert.throws(() => withApolloContext({ conversationId: 'c1', turnId: '' }, () => {}), TypeError);
});
