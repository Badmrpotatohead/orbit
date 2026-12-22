import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'dotenv';

export const PROJECT_DATABASE_ENV_KEYS = Object.freeze([
  'DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'SCHEMA_CHECK_DATABASE_URL',
]);

// The operator opts in the registered project, never an agent-supplied path.
// Keep credentials in memory: no env-file copies, config values or row metadata.
export async function readProjectDatabaseEnvironment({ projectRoot, enabled = false, nativeVerification = null }) {
  if (enabled !== true) return null;
  if (nativeVerification) throw new Error('Project database credentials cannot enter a scoped native verification run.');
  const path = join(projectRoot, '.env.local');
  let file;
  let parsed;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error(), { code: 'REGULAR_FILE_REQUIRED' });
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    parsed = parse(await file.readFile('utf8'));
  } catch (error) {
    // Never include file contents, dotenv values or a driver URL in a report.
    throw new Error(`Project database configuration could not be read from .env.local (${error?.code || 'READ_FAILED'}).`);
  } finally {
    await file?.close();
  }
  const env = Object.fromEntries(PROJECT_DATABASE_ENV_KEYS
    .filter(key => typeof parsed[key] === 'string' && parsed[key].trim())
    .map(key => [key, parsed[key]]));
  if (!Object.keys(env).length) throw new Error('Project .env.local has no configured database variables.');
  return env;
}

export function applyProjectDatabaseEnvironment(base, databaseEnv) {
  if (!databaseEnv) return base;
  const env = { ...base };
  // An opted-in project must not inherit another database from Orbit's own env.
  for (const key of PROJECT_DATABASE_ENV_KEYS) delete env[key];
  for (const key of PROJECT_DATABASE_ENV_KEYS) {
    if (Object.hasOwn(databaseEnv, key)) env[key] = databaseEnv[key];
  }
  return env;
}
