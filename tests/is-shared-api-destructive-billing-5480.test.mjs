import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const definitionSource = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
const handlerSource = readFileSync(new URL('../src/mcp-tools/billing.js', import.meta.url), 'utf8');
const source = `${definitionSource}\n${handlerSource}`;

const toolNames = [
  'is_cancel_generation',
  'is_cancel_icon_generation',
  'is_delete_world',
  'is_delete_character',
  'is_delete_icon_generation',
  'is_topup_credits',
];

function handlerBlock(name) {
  const start = handlerSource.indexOf(`// ── ${name} ──`);
  assert.notEqual(start, -1, `missing handler marker for ${name}`);
  const end = handlerSource.indexOf('// ──', start + 10);
  return handlerSource.slice(start, end === -1 ? undefined : end);
}

test('cancel, delete, and top-up tools each have one definition and handler', () => {
  for (const name of toolNames) {
    assert.equal(definitionSource.split(`name: '${name}'`).length - 1, 1, `definition collision for ${name}`);
    assert.equal(handlerSource.split(`name === '${name}'`).length - 1, 1, `handler collision for ${name}`);
  }
});

test('cancel and delete handlers relay the native IS contracts without idempotency keys', () => {
  const cancelGeneration = handlerBlock('is_cancel_generation');
  assert.match(cancelGeneration, /path: '\/api\/generate\/cancel'/);
  assert.ok(cancelGeneration.includes('body: {}'));

  const expected = new Map([
    ['is_cancel_icon_generation', ["path: '/api/icon-gen/cancel'", 'body: {}']],
    ['is_delete_world', ["method: 'DELETE'", "path: `/api/world-gen/${encodeURIComponent(args.worldId || '')}`"]],
    ['is_delete_character', ["method: 'DELETE'", "path: `/api/characters/${encodeURIComponent(args.id || '')}`"]],
    ['is_delete_icon_generation', ["path: '/api/icon-passes/delete'", 'body: { outputDir: args.outputDir, projectId: args.projectId, filePath: args.filePath, fileName: args.fileName }']],
  ]);

  for (const [name, snippets] of expected) {
    const block = handlerBlock(name);
    for (const snippet of snippets) assert.ok(block.includes(snippet), `${name} missing ${snippet}`);
    assert.equal(block.includes('idempotencyKey'), false, `${name} must not add an idempotency key`);
  }
});

test('top-up exposes the exact money warning and rejects invalid cents before relay', () => {
  assert.ok(source.includes(
    // #8524 — the tool now confirms for the caller with an operator card.
    'amount_cents is in US cents (500 = $5.00), at most 50000 ($500.00). This can charge a real payment method. Operator sessions only: project-scoped and read-only sessions are refused. Every top-up raises a confirmation card on the Orbit dashboard showing the dollar amount, and nothing is sent to Image Studio until the operator approves it.',
  ));
  assert.match(source, /amount_cents: \{ type: 'integer', minimum: 1,/);

  const block = handlerBlock('is_topup_credits');
  const validationIndex = block.indexOf('!Number.isInteger(args.amount_cents) || args.amount_cents <= 0');
  const relayIndex = block.indexOf('return await _isRelay');
  assert.ok(validationIndex >= 0 && validationIndex < relayIndex, 'amount validation must run before _isRelay');
  assert.ok(block.includes("path: '/api/credits/topup'"));
  assert.ok(block.includes('body: { amount_cents: args.amount_cents }'));
});
