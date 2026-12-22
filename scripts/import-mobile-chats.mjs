import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatsDir as defaultSourceDir, orbitDir, queueDb as defaultDbPath } from '../src/paths.js';
import { getDatabase } from '../src/db-driver.js';

const DEFAULT_MARKER_NAME = 'mobile-chats-imported.json';

function timestamp(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function safeMessages(value) {
  return Array.isArray(value) ? value : [];
}

function safeProject(value, filePath) {
  const explicit = String(value || '').trim();
  if (explicit) return explicit.slice(0, 200);
  return basename(dirname(filePath)).trim().slice(0, 200) || 'legacy-mobile';
}

function ensureImportSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS apollo_folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#8d4b00',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      context_pins TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS apollo_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New conversation',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      project_slug TEXT,
      folder_id TEXT,
      starred INTEGER NOT NULL DEFAULT 0,
      sidebar_group TEXT,
      sidebar_order REAL,
      sidebar_archived INTEGER NOT NULL DEFAULT 0,
      handoff_parent_id TEXT,
      onboarding_session_id TEXT,
      retired_at INTEGER,
      messages TEXT NOT NULL DEFAULT '[]',
      context_tokens INTEGER NOT NULL DEFAULT 0,
      handoff_summary_failed INTEGER,
      artifacts TEXT DEFAULT '[]'
    );
  `);
  try { db.exec('ALTER TABLE apollo_conversations ADD COLUMN project_slug TEXT'); } catch (error) {
    if (!String(error?.message || '').includes('duplicate column name')) throw error;
  }
}

function collectLegacyFiles(sourceDir) {
  if (!existsSync(sourceDir)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) files.push(path);
    }
  };
  walk(sourceDir);
  return files.sort();
}

export function importLegacyMobileChats({
  db,
  sourceDir = defaultSourceDir,
  markerPath = join(orbitDir, DEFAULT_MARKER_NAME),
  dbPath = defaultDbPath,
  log = console.log,
} = {}) {
  const source = resolve(sourceDir);
  const marker = resolve(markerPath);
  if (!existsSync(source)) return { skipped: true, reason: 'legacy-directory-missing', imported: 0, skippedCount: 0, failed: 0 };
  if (existsSync(marker)) return { skipped: true, reason: 'marker-present', imported: 0, skippedCount: 0, failed: 0 };

  const ownedDb = db || getDatabase(dbPath);
  ensureImportSchema(ownedDb);
  const files = collectLegacyFiles(source);
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const folderByProject = new Map();

  const ensureFolder = (project, now) => {
    if (folderByProject.has(project)) return folderByProject.get(project);
    const existing = ownedDb.prepare('SELECT id FROM apollo_folders WHERE name = ? ORDER BY created_at ASC LIMIT 1').get(project);
    if (existing?.id) {
      folderByProject.set(project, existing.id);
      return existing.id;
    }
    const id = `legacy-mobile-project:${project}`;
    ownedDb.prepare(`
      INSERT OR IGNORE INTO apollo_folders (id, name, color, created_at, updated_at, context_pins)
      VALUES (?, ?, '#8d4b00', ?, ?, '[]')
    `).run(id, project, now, now);
    folderByProject.set(project, id);
    return id;
  };

  const insert = ownedDb.transaction((filePath) => {
    let record;
    try { record = JSON.parse(readFileSync(filePath, 'utf8')); }
    catch { failed += 1; return; }
    const id = String(record?.id || basename(filePath, '.json')).trim();
    if (!id) { failed += 1; return; }
    if (ownedDb.prepare('SELECT 1 FROM apollo_conversations WHERE id = ?').get(id)) {
      skipped += 1;
      return;
    }
    const now = Date.now();
    const created = timestamp(record.created ?? record.created_at, now);
    const updated = timestamp(record.updated ?? record.updated_at, created);
    const project = safeProject(record.project ?? record.project_slug, filePath);
    const title = String(record.title || 'New conversation').trim().slice(0, 200) || 'New conversation';
    const messages = safeMessages(record.messages);
    const folderId = ensureFolder(project, now);
    ownedDb.prepare(`
      INSERT INTO apollo_conversations
        (id, title, created_at, updated_at, project_slug, folder_id, starred, messages, context_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, created, updated, project, folderId, record.starred ? 1 : 0,
      JSON.stringify(messages), Number(record.totalTokens?.input || record.context_tokens || 0) || 0);
    imported += 1;
  });

  for (const filePath of files) {
    try { insert(filePath); }
    catch (error) { failed += 1; log(`[mobile-chat-import] failed ${filePath}: ${error.message}`); }
  }
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ version: 1, source, files: files.length, imported, skipped, failed }, null, 2) + '\n', 'utf8');
  const result = { skipped: false, source, marker, files: files.length, imported, skippedCount: skipped, failed };
  log(`[mobile-chat-import] imported=${imported} skipped=${skipped} failed=${failed} source=${source}`);
  if (ownedDb !== db) ownedDb.close();
  return result;
}

function cliArgs(argv) {
  const args = new Map();
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) args.set(argv[i].slice(2), argv[i + 1]);
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = cliArgs(process.argv);
  importLegacyMobileChats({ sourceDir: args.get('source') || defaultSourceDir, markerPath: args.get('marker') || join(orbitDir, DEFAULT_MARKER_NAME), dbPath: args.get('db') || defaultDbPath });
}
