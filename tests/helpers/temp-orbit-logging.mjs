// Import before production modules: paths.js captures this setting at import time.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const prefix = resolve(tmpdir(), 'orbit-test-logging-');
const root = mkdtempSync(prefix);
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const { getLogPath, log } = await import('../../src/logger.js');
if (getLogPath() !== join(process.env.ORBIT_CONFIG_DIR, 'orbit.log')) {
  throw new Error('Fixture logger was imported before its temporary configuration');
}
log('[isolated-logger-fixture] temporary logger configured');
process.on('exit', () => {
  if (!root.startsWith(prefix) || !root.startsWith(`${resolve(tmpdir())}${sep}`)) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
