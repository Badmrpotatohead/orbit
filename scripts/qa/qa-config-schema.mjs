// qa-config-schema.mjs — Orbit-specific QA script
// Validates ~/.orbit/config.json has required fields

import { readFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const checks = [];
const failed = [];

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

const configPath = join(homedir(), '.orbit', 'config.json');

if (!checkValue('config.json exists', existsSync(configPath), `Not found at ${configPath}`)) {
  console.log(JSON.stringify({ script: 'qa-config-schema', pass: false, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
  process.exit(1);
}

let config;
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (err) {
  checkValue('config.json is valid JSON', false, `Parse error: ${err.message}`);
  console.log(JSON.stringify({ script: 'qa-config-schema', pass: false, checks, failed, skipped: false, environment_error: err.message, duration_ms: 0 }));
  process.exit(1);
}

const hasProjects = config.projects != null && typeof config.projects === 'object' && Object.keys(config.projects).length > 0;
checkValue('projects key present and non-empty', hasProjects, `projects key missing or empty`);

// Check each project entry has a path field
const projectKeys = Object.keys(config.projects ?? {});
const missingPath = projectKeys.filter(k => !config.projects[k].path);
checkValue('all project entries have path field',
  missingPath.length === 0,
  `Projects missing path field: ${missingPath.join(', ')}`
);

if (checks.every(c => c.pass)) {
  checks.forEach(c => { c.message = `OK — ${projectKeys.length} project(s) registered`; });
}

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-config-schema', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);
