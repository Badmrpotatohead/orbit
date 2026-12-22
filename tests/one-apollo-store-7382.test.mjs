import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getDatabase } from '../src/db-driver.js';
import { importLegacyMobileChats } from '../scripts/import-mobile-chats.mjs';

test('legacy mobile conversations import once into the Apollo store and retain project folders', () => {
  mkdirSync(resolve('.tmp'), { recursive: true });
  const root = mkdtempSync(join(resolve('.tmp'), 'one-apollo-7382-'));
  const source = join(root, 'legacy-chats');
  const marker = join(root, 'mobile-chats-imported.json');
  const dbPath = join(root, 'queue.db');
  mkdirSync(join(source, 'orbit'), { recursive: true });
  mkdirSync(join(source, 'hereforit'), { recursive: true });
  const fixture = (id, project, title) => writeFileSync(join(source, project, `${id}.json`), JSON.stringify({
    id, project, title, created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:01.000Z',
    messages: [{ role: 'user', content: title }],
  }), 'utf8');
  fixture('fixture-1', 'orbit', 'First thread');
  fixture('fixture-2', 'orbit', 'Second thread');
  fixture('fixture-3', 'hereforit', 'Third thread');
  const logs = [];
  const db = getDatabase(dbPath);
  try {
    const first = importLegacyMobileChats({ sourceDir: source, markerPath: marker, db, log: (line) => logs.push(line) });
    assert.equal(first.imported, 3);
    assert.equal(first.failed, 0);
    assert.equal(first.skipped, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM apollo_conversations').get().count, 3);
    assert.deepEqual(db.prepare('SELECT project_slug FROM apollo_conversations ORDER BY id').all().map((row) => row.project_slug), ['orbit', 'orbit', 'hereforit']);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM apollo_folders').get().count, 2);
    assert.equal(existsSync(join(source, 'orbit', 'fixture-1.json')), true);

    const second = importLegacyMobileChats({ sourceDir: source, markerPath: marker, db, log: (line) => logs.push(line) });
    assert.equal(second.skipped, true);
    assert.equal(second.reason, 'marker-present');
    assert.match(logs.join('\n'), /imported=3 skipped=0 failed=0/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('One Apollo routes and stale-save contract are statically wired', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const chat = readFileSync(resolve('src/chat.js'), 'utf8');
  const queue = readFileSync(resolve('src/queue.js'), 'utf8');
  const api = readFileSync(resolve('orbit-mobile/src/services/api.ts'), 'utf8');
  const mobileUi = readFileSync(resolve('orbit-mobile/src/components/Chat.tsx'), 'utf8');
  assert.equal(existsSync(resolve('src', 'mobile-' + 'chat.js')), false);
  assert.doesNotMatch(server, new RegExp('mountMobile' + 'ChatRoutes'));
  assert.match(chat, /app\.post\('\/api\/apollo\/chat'/);
  assert.match(server, /app\.use\('\/api\/apollo', requireMobileToken/);
  assert.ok(server.includes("if (!/^\\/conversations(?:\\/|$)/.test(req.path || ''))"));
  assert.match(server, /code: 'STALE_CONVERSATION'/);
  assert.match(queue, /project_slug TEXT/);
  assert.match(api, /\/api\/apollo\/conversations/);
  assert.match(api, /\/api\/apollo\/chat/);
  assert.match(mobileUi, /GPT-5\.6 Luna/);
  assert.doesNotMatch(mobileUi, /ModelSelectorSheet|MODEL_OPTIONS/);
});
