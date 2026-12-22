import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDatabase } from '../src/db-driver.js';
import { queueDb } from '../src/paths.js';
import { PublicationShadowStore, PUBLICATION_SHADOW_SCHEMA_VERSION } from '../src/publication-shadow.js';

function parseArgs(argv) {
  let databasePath = queueDb;
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db') databasePath = resolve(String(argv[++index] || ''));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { databasePath };
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function readPublicationShadowReport(databasePath) {
  const db = getDatabase(databasePath, { readonly: true, fileMustExist: true });
  try {
    if (!tableExists(db, 'publication_shadow_intents')) {
      return {
        schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
        available: false,
        reason: 'publication-shadow-schema-unavailable',
      };
    }
    const store = new PublicationShadowStore(db, { ensureSchema: false });
    return {
      schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
      available: true,
      diagnostics: store.diagnostics(),
      snapshot: store.snapshot(),
    };
  } finally {
    db.close();
  }
}

function main() {
  const { databasePath } = parseArgs(process.argv);
  process.stdout.write(`${JSON.stringify(readPublicationShadowReport(databasePath), null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
