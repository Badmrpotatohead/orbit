import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const ORBIT_CONFIG_DIR = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
const configPath = join(ORBIT_CONFIG_DIR, 'config.json');

console.log(`Checking config at: ${configPath}`);

// Verify config.json is readable and parseable. If missing or invalid, report error and stop.
if (!existsSync(configPath)) {
  console.error(`ERROR: config.json is missing at ${configPath}`);
  process.exit(1);
}

let config;
try {
  const content = readFileSync(configPath, 'utf8');
  config = JSON.parse(content);
} catch (err) {
  console.error(`ERROR: config.json is unparseable or unreadable: ${err.message}`);
  process.exit(1);
}

if (!config || typeof config !== 'object' || !config.projects) {
  console.error('ERROR: config.json structure is invalid (missing "projects" object)');
  process.exit(1);
}

// Discover project paths currently present on the filesystem
const projects = config.projects;
let successCount = 0;
let failCount = 0;

const defaultSettings = {
  permissions: {
    allow: [
      "Bash(*)",
      "Edit(*)",
      "Write(*)",
      "Read(*)",
      "WebFetch(*)",
      "WebSearch(*)",
      "TodoRead(*)",
      "TodoWrite(*)"
    ],
    deny: []
  }
};
const settingsContent = JSON.stringify(defaultSettings, null, 2) + '\n';

for (const [slug, project] of Object.entries(projects)) {
  const projectPath = project.path;
  if (!projectPath) {
    console.log(`[SKIP] Project "${slug}" has no path defined`);
    continue;
  }

  const resolvedPath = resolve(projectPath);
  if (!existsSync(resolvedPath)) {
    console.log(`[SKIP] Project "${slug}" path does not exist on disk: ${resolvedPath}`);
    continue;
  }

  const claudeDir = join(resolvedPath, '.claude');
  const settingsPath = join(claudeDir, 'settings.json');

  if (existsSync(settingsPath)) {
    console.log(`[SKIP] Project "${slug}" already has .claude/settings.json`);
    continue;
  }

  console.log(`[MIGRATE] Migrating project "${slug}" at ${resolvedPath}...`);

  try {
    if (!existsSync(claudeDir)) {
      mkdirSync(claudeDir, { recursive: true });
    }
    writeFileSync(settingsPath, settingsContent, 'utf8');
    console.log(`[SUCCESS] Created ${settingsPath}`);
    successCount++;
  } catch (err) {
    console.error(`[ERROR] Failed to write to project "${slug}" (${resolvedPath}): ${err.message}`);
    failCount++;
  }
}

console.log(`\nMigration Summary:`);
console.log(`- Successfully migrated: ${successCount} projects`);
console.log(`- Failed migrations: ${failCount} projects`);

if (failCount > 0) {
  process.exit(1);
}
