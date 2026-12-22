#!/usr/bin/env node

import { execFile } from '../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { loadConfig } from '../src/config.js';
import { syncClaudeCodeMcpServersForProject } from '../src/routes/settings.js';
import { primeMasterPasswordCache } from '../src/vault-key.js';

const execFileAsync = promisify(execFile);

function fail(message) {
  console.error(`[claude-code-mcp] FAIL: ${message}`);
  process.exitCode = 1;
}

function info(message) {
  console.log(`[claude-code-mcp] ${message}`);
}

function serverNames(config) {
  return (Array.isArray(config.mcpServers) ? config.mcpServers : [])
    .map((server) => String(server?.name || '').trim().toLowerCase())
    .filter(Boolean);
}

async function readProjectMcpConfig(projectRoot) {
  const configPath = join(projectRoot, '.mcp.json');
  if (!existsSync(configPath)) return { configPath, config: {} };
  const raw = await readFile(configPath, 'utf8');
  return { configPath, config: raw.trim() ? JSON.parse(raw) : {} };
}

async function main() {
  const slug = String(process.argv[2] || 'orbit').trim();
  const config = loadConfig();
  const project = config.projects?.[slug];
  if (!project?.path) {
    fail(`Project "${slug}" is not configured.`);
    return;
  }

  const projectRoot = resolve(project.path);
  const expectedNames = serverNames(config);
  if (expectedNames.length === 0) {
    info('No Settings MCP servers are configured; nothing to verify.');
    return;
  }

  await primeMasterPasswordCache();
  const syncResult = await syncClaudeCodeMcpServersForProject(projectRoot, config.mcpServers || []);
  const { configPath, config: mcpConfig } = await readProjectMcpConfig(projectRoot);
  const configuredNames = new Set(Object.keys(mcpConfig.mcpServers || {}).map((name) => name.toLowerCase()));
  const missingFromFile = expectedNames.filter((name) => !configuredNames.has(name));
  if (missingFromFile.length > 0) {
    fail(`Missing from project .mcp.json: ${missingFromFile.join(', ')}`);
    return;
  }

  let listOutput = '';
  try {
    const result = await execFileAsync('claude', ['mcp', 'list'], {
      cwd: projectRoot,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    listOutput = `${result.stdout || ''}\n${result.stderr || ''}`.toLowerCase();
  } catch (err) {
    listOutput = `${err.stdout || ''}\n${err.stderr || ''}`.toLowerCase();
    fail(`claude mcp list failed for project "${slug}".`);
    return;
  }

  const missingFromClaude = expectedNames.filter((name) => !listOutput.includes(name.toLowerCase()));
  if (missingFromClaude.length > 0) {
    fail(`Missing from claude mcp list: ${missingFromClaude.join(', ')}`);
    return;
  }

  info(`Synced ${expectedNames.length} Settings MCP server(s) to ${syncResult.configPath || configPath}.`);
  info(`Claude Code lists: ${expectedNames.join(', ')}.`);
}

main().catch((err) => {
  fail(err?.message || String(err));
});
