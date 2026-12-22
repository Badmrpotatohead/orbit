// ============================================================
// Orbit Glossary — modal history tests
// ============================================================
// Run via: node --test src/glossary/__tests__/modal-history.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { ModalHistory } from '../ui/modal-history.js';

test('ModalHistory: empty initial state', () => {
  const h = new ModalHistory();
  assert.equal(h.current(), null);
  assert.equal(h.canGoBack(), false);
  assert.equal(h.canGoForward(), false);
  assert.deepEqual(h.breadcrumb(), []);
  assert.equal(h.size(), 0);
});

test('ModalHistory: push then back/forward', () => {
  const h = new ModalHistory();
  h.push('cursor');
  h.push('vs-code');
  h.push('electron');
  assert.equal(h.current(), 'electron');
  assert.deepEqual(h.breadcrumb(), ['cursor', 'vs-code', 'electron']);
  assert.equal(h.canGoBack(), true);
  assert.equal(h.canGoForward(), false);

  assert.equal(h.back(), 'vs-code');
  assert.equal(h.current(), 'vs-code');
  assert.equal(h.canGoBack(), true);
  assert.equal(h.canGoForward(), true);

  assert.equal(h.back(), 'cursor');
  assert.equal(h.canGoBack(), false);

  assert.equal(h.forward(), 'vs-code');
  assert.equal(h.forward(), 'electron');
  assert.equal(h.canGoForward(), false);
});

test('ModalHistory: pushing a new slug after going back truncates forward', () => {
  const h = new ModalHistory();
  h.push('a');
  h.push('b');
  h.push('c');
  h.back(); // → b
  h.back(); // → a
  h.push('z'); // truncates b, c

  assert.deepEqual(h.breadcrumb(), ['a', 'z']);
  assert.equal(h.canGoForward(), false);
});

test('ModalHistory: pushing the same slug as current is a no-op', () => {
  const h = new ModalHistory();
  h.push('a');
  h.push('a');
  h.push('a');
  assert.equal(h.size(), 1);
});

test('ModalHistory: replace overwrites current without growing history', () => {
  const h = new ModalHistory();
  h.replace('a');
  assert.equal(h.size(), 1);
  h.replace('b');
  assert.equal(h.size(), 1);
  assert.equal(h.current(), 'b');
});

test('ModalHistory: clear resets state', () => {
  const h = new ModalHistory();
  h.push('a');
  h.push('b');
  h.clear();
  assert.equal(h.size(), 0);
  assert.equal(h.current(), null);
});

test('ModalHistory: back/forward at edges return null', () => {
  const h = new ModalHistory();
  assert.equal(h.back(), null);
  assert.equal(h.forward(), null);
  h.push('a');
  assert.equal(h.back(), null);
  assert.equal(h.forward(), null);
});

test('ModalHistory: ignores invalid input', () => {
  const h = new ModalHistory();
  h.push(null);
  h.push('');
  h.push(undefined);
  assert.equal(h.size(), 0);
});
