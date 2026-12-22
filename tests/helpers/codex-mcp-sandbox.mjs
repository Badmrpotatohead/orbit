import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Set after the production-queue guard records the real queue, before imports
// bind paths.js. Writer tests must never self-test against the user's server.
mkdirSync(join(process.cwd(), '.orbit/tmp'), { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(process.cwd(), '.orbit/tmp/codex-unit-'));
process.env.ORBIT_PORT = '1';

writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: process.env.ORBIT_CONFIG_DIR, projects: {}, settings: {} }));
