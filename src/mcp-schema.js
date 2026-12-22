import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MCP_SCHEMA_VERSION_PATH = join(__dirname, '..', 'schema-version.json');
// Last-resort fallback if the file is ever absent from a package (it is the
// authoritative source when present). Keeps the server alive instead of exiting.
const FALLBACK_SCHEMA_VERSION = 8;
const FALLBACK_UPDATED_AT = '1970-01-01T00:00:00.000Z';

export function readMcpSchemaVersion() {
  let raw;
  try {
    raw = readFileSync(MCP_SCHEMA_VERSION_PATH, 'utf8');
  } catch (err) {
    // Degrade gracefully instead of exiting the whole server if the file is
    // missing from a package (e.g. omitted from the electron-builder bundle).
    console.warn(`[mcp-schema] schema-version.json unavailable at ${MCP_SCHEMA_VERSION_PATH}; using fallback v${FALLBACK_SCHEMA_VERSION}: ${err.message}`);
    return { schemaVersion: FALLBACK_SCHEMA_VERSION, updatedAt: FALLBACK_UPDATED_AT };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`[mcp-schema] Invalid JSON in ${MCP_SCHEMA_VERSION_PATH}: ${err.message}`);
  }

  const schemaVersion = Number.parseInt(parsed?.schemaVersion, 10);
  if (!Number.isInteger(schemaVersion) || schemaVersion <= 0) {
    throw new Error(`[mcp-schema] Invalid schemaVersion in ${MCP_SCHEMA_VERSION_PATH}`);
  }

  const updatedAt = typeof parsed?.updatedAt === 'string' ? parsed.updatedAt.trim() : '';
  if (!updatedAt) {
    throw new Error(`[mcp-schema] Missing updatedAt in ${MCP_SCHEMA_VERSION_PATH}`);
  }
  if (Number.isNaN(Date.parse(updatedAt))) {
    throw new Error(`[mcp-schema] Invalid updatedAt in ${MCP_SCHEMA_VERSION_PATH}`);
  }

  return { schemaVersion, updatedAt };
}
