import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSingleWorktreeRemovalAuthority,
  inventoryWorktreeRemoveInvocations,
} from './helpers/worktree-remove-inventory.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Prompt #6318: git worktree removal has one sanctioned invocation site', () => {
  const authority = assertSingleWorktreeRemovalAuthority(projectRoot);
  assert.equal(authority.file, 'src/worktree-removal-authority.js');
});

test('Prompt #6318: guard inventories wrapper calls structurally', () => {
  const current = inventoryWorktreeRemoveInvocations(projectRoot);
  assert.ok(Array.isArray(current));
  assert.ok(current.every(entry => Number.isInteger(entry.line) && entry.line > 0));
});
