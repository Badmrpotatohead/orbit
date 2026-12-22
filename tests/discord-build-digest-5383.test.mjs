import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { collectShippedBuildNotes, advanceDigestWatermark, formatBuildNotes } from '../src/discord-build-digest.js';

const plugin = new DatabaseSync(':memory:');
const queue = new DatabaseSync(':memory:');
queue.exec(`CREATE TABLE prompts (id INTEGER, project TEXT, prompt_number TEXT, content TEXT, verdict TEXT, verdict_written_at TEXT, completed_at TEXT, updated_at TEXT)`);
const add = queue.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
add.run(1, 'orbit', '5314', '[Orbit] Prompt #5314 — Pipeline reliability', 'shipped', '2026-07-17T10:00:00.000Z', null, null);
// This represents a raw failure later resolved to canonical shipped.
add.run(2, 'orbit-mobile', '5315', '[Orbit] Prompt #5315 — Mobile setup made simpler', 'shipped', '2026-07-17T11:00:00.000Z', null, null);
add.run(3, 'orbit', '5316', '[Orbit] Prompt #5316 — Not public', 'failed', '2026-07-17T12:00:00.000Z', null, null);

let collected = collectShippedBuildNotes(plugin, queue);
assert.equal(collected.rows.length, 2, 'only canonical shipped rows are collected');
assert.ok(collected.rows.some((row) => row.prompt_number === '5315'), 'resolved-shipped row is included');
assert.ok(!collected.rows.some((row) => row.prompt_number === '5316'), 'failed row is excluded');
const notes = formatBuildNotes(collected.rows);
assert.match(notes, /• Pipeline reliability \(#5314\)/, 'digest is a plain list of shipped prompt subjects');
assert.match(notes, /• Mobile setup made simpler \(#5315\)/);
const firstWatermark = advanceDigestWatermark(plugin, collected.rows);
assert.equal(firstWatermark, '2026-07-17T11:00:00.000Z');
collected = collectShippedBuildNotes(plugin, queue);
assert.equal(collected.rows.length, 0, 'watermark advances after posting');
console.log('discord build digest collector: PASS');
