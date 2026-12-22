// Standalone verification for #2094 — discord_digest + Apollo digest injection.
// Inserts test rows into the real plugin data.db, exercises discordDigest,
// markDigestSeen and buildApolloDiscordDigest, asserts every FAILURE CONDITION,
// then deletes every test row it created.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { buildApolloDiscordDigest } from '../src/discord-digest.js';

const require = createRequire(import.meta.url);
const PLUGIN_DIR = join(homedir(), '.orbit', 'plugins', 'orbit-discord');
const DB_PATH = join(PLUGIN_DIR, 'data.db');
const TAG = 'test2094-';
const CH = 'test2094-channel';

let failed = 0;
function check(label, cond) {
  console.log((cond ? 'PASS ' : 'FAIL ') + label);
  if (!cond) failed++;
}

const db = new DatabaseSync(DB_PATH);

function cleanup() {
  try {
    db.prepare(`DELETE FROM message_log WHERE message_id LIKE '${TAG}%'`).run();
    db.prepare(`DELETE FROM monitored_channels WHERE channel_id = ?`).run(CH);
  } catch (e) { console.log('cleanup error: ' + e.message); }
}

cleanup(); // start clean

const nowIso = new Date().toISOString();
const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
const t1 = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
const t2 = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
const t3 = new Date(Date.now() - 1 * 3600 * 1000).toISOString();

db.prepare(
  'INSERT INTO monitored_channels (channel_id, channel_name, guild_name, enabled) VALUES (?,?,?,1)',
).run(CH, 'orbit-updates', 'Test Guild');

const ins = db.prepare(
  'INSERT INTO message_log (message_id, channel_id, author_id, author_name, content, timestamp, flagged, flag_reason, seen) ' +
  'VALUES (?,?,?,?,?,?,?,?,?)',
);
// A: high, recent, unseen
ins.run(TAG + 'A', CH, '1', 'Alex', 'orbit worktree fix shipped', t1, 1, 'priority:high|reason:keyword:orbit', 0);
// B: normal, recent, unseen
ins.run(TAG + 'B', CH, '2', 'Bri', 'question about orbit', t3, 1, 'priority:normal|reason:project_name:orbit', 0);
// E: old-format flag_reason → priority defaults normal; mid timestamp
ins.run(TAG + 'E', CH, '3', 'Cas', 'legacy flagged row', t2, 1, 'keyword: foo', 0);
// C: already seen → excluded
ins.run(TAG + 'C', CH, '4', 'Dee', 'already seen', nowIso, 1, 'priority:high|reason:keyword:orbit', 1);
// D: too old → excluded
ins.run(TAG + 'D', CH, '5', 'Eve', 'stale message', oldIso, 1, 'priority:high|reason:keyword:orbit', 0);

const plugin = require(join(PLUGIN_DIR, 'index.js'));
const { discordDigest, markDigestSeen, parseFlagPriority } = plugin._internal;

// ── parseFlagPriority ──────────────────────────────────────────────────────
check('parseFlagPriority high', parseFlagPriority('priority:high|reason:keyword:orbit') === 'high');
check('parseFlagPriority normal', parseFlagPriority('priority:normal|reason:x:y') === 'normal');
check('parseFlagPriority low', parseFlagPriority('priority:low|reason:x:y') === 'low');
check('parseFlagPriority legacy → normal', parseFlagPriority('keyword: foo') === 'normal');

// ── discordDigest ──────────────────────────────────────────────────────────
const dg = discordDigest({ since_hours: 24 });
check('digest not empty', dg.empty === false);
check('digest has 3 rows (A,B,E; C seen, D stale excluded)', dg.flagged.length === 3);
const ids = dg.flagged.map((f) => f.message_id);
check('excludes seen row C', !ids.includes(TAG + 'C'));
check('excludes stale row D', !ids.includes(TAG + 'D'));
check('ordered oldest-first', ids[0] === TAG + 'A' && ids[1] === TAG + 'E' && ids[2] === TAG + 'B');
const byId = Object.fromEntries(dg.flagged.map((f) => [f.message_id, f]));
check('A priority high', byId[TAG + 'A'].priority === 'high');
check('B priority normal', byId[TAG + 'B'].priority === 'normal');
check('E legacy priority normal', byId[TAG + 'E'].priority === 'normal');
check('channel_name resolved', byId[TAG + 'A'].channel_name === 'orbit-updates');
check('summary present', /3 flagged messages across 1 channel since 24h ago/.test(dg.summary));
check('flagged item shape', ['channel_id', 'channel_name', 'author_name', 'content', 'timestamp', 'priority', 'flag_reason']
  .every((k) => k in byId[TAG + 'A']));

// discordDigest must NOT mark rows seen.
const seenAfterDigest = db.prepare(
  `SELECT COUNT(*) AS c FROM message_log WHERE message_id LIKE '${TAG}%' AND message_id IN ('${TAG}A','${TAG}B','${TAG}E') AND seen = 1`,
).get().c;
check('discordDigest did NOT mark rows seen', seenAfterDigest === 0);

// ── since_hours window ─────────────────────────────────────────────────────
const wide = discordDigest({ since_hours: 72 });
check('since_hours=72 includes stale row D', wide.flagged.some((f) => f.message_id === TAG + 'D'));

// ── channel_ids filter ─────────────────────────────────────────────────────
const filtered = discordDigest({ since_hours: 24, channel_ids: ['nonexistent-channel'] });
check('channel_ids filter excludes non-matching', filtered.empty === true);

// ── buildApolloDiscordDigest (injection + mark seen) ───────────────────────
const block = buildApolloDiscordDigest();
check('injection block built', typeof block === 'string' && block.length > 0);
check('block has DISCORD DIGEST header', /^\[DISCORD DIGEST — last 24h — /.test(block));
check('block has END marker', /\[END DISCORD DIGEST\]$/.test(block));
check('block has 🔴 HIGH prefix for A', block.includes('🔴 HIGH [orbit-updates] @Alex:'));
check('block has 🟡 NORMAL prefix', block.includes('🟡 NORMAL [orbit-updates]'));

const seenAfterInject = db.prepare(
  `SELECT COUNT(*) AS c FROM message_log WHERE message_id IN ('${TAG}A','${TAG}B','${TAG}E') AND seen = 1`,
).get().c;
check('injection marked all 3 included rows seen', seenAfterInject === 3);
const dStillUnseen = db.prepare(`SELECT seen FROM message_log WHERE message_id = '${TAG}D'`).get().seen;
check('excluded stale row D still unseen', Number(dStillUnseen) === 0);

// ── second digest is empty (all unseen now consumed) ───────────────────────
const dg2 = discordDigest({ since_hours: 24 });
check('second digest empty after injection', dg2.empty === true && dg2.flagged.length === 0);
const block2 = buildApolloDiscordDigest();
check('empty digest injects nothing (null block)', block2 === null);

cleanup();
db.close();

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
