import assert from 'node:assert/strict';
import { _fmtCodexStreamChunk } from '../src/server.js';

const ctx = {};
const msg = JSON.stringify({ type: 'agent_message', text: '<b>\u2713 hello</b>' }) + '\n';
assert.equal(_fmtCodexStreamChunk(msg.slice(0, 9), ctx), '');
assert.equal(_fmtCodexStreamChunk(msg.slice(9), ctx), '&lt;b&gt;\u2713 hello&lt;/b&gt;\n');
assert.equal(ctx.buffer, '');

const commandCtx = {};
const commandStart = JSON.stringify({
  type: 'item.started',
  item: { type: 'command_execution', command: 'npm test' },
}) + '\n';
assert.equal(_fmtCodexStreamChunk(commandStart, commandCtx), 'exec npm test\n');

const commandDone = JSON.stringify({
  type: 'item.completed',
  item: { type: 'command_execution', exit_code: 1, aggregated_output: '\u001b[31mFAIL <x>\u001b[0m\r\nnext' },
}) + '\n';
assert.equal(_fmtCodexStreamChunk(commandDone, commandCtx), 'exited:\nFAIL &lt;x&gt;\nnext\n');

const unknown = _fmtCodexStreamChunk(JSON.stringify({ type: 'custom.event', payload: '<raw>' }) + '\n', {});
assert.equal(unknown, '');

const skipped = [
  { type: 'thread.started' },
  { type: 'turn.started' },
  { type: 'turn.completed' },
  { type: 'reasoning', text: 'hidden' },
].map((evt) => JSON.stringify(evt)).join('\n') + '\n';
const skippedOut = _fmtCodexStreamChunk(skipped, {});
assert.match(skippedOut, /codex session started/);
assert.match(skippedOut, /turn completed/);
assert.match(skippedOut, /hidden/);

const longOutput = 'x'.repeat(2100);
const truncated = _fmtCodexStreamChunk(JSON.stringify({
  type: 'item.completed',
  item: { type: 'command_execution', exit_code: 0, aggregated_output: longOutput },
}) + '\n', {});
assert.match(truncated, /^succeeded:\n/);
assert.match(truncated, /\.\.\. \[truncated\]\n$/);
assert.ok(truncated.length < 2050);

const utf8Ctx = {};
const utf8Line = Buffer.from(JSON.stringify({ type: 'agent_message', text: 'snow \u2603' }) + '\n', 'utf8');
const splitAt = utf8Line.indexOf(Buffer.from('\u2603', 'utf8')) + 1;
assert.equal(_fmtCodexStreamChunk(utf8Line.subarray(0, splitAt), utf8Ctx), '');
assert.equal(_fmtCodexStreamChunk(utf8Line.subarray(splitAt), utf8Ctx), 'snow \u2603\n');

console.log('codex stream formatter tests passed');
