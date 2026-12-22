#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installManagedSecurityTool, lockedPackages } from '../src/security/toolchain-manager.js';
import { formatSecurityToolFailure, loadSecurityToolCatalog } from '../src/security/toolchain-resolver.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const defaultManagedRoot = join(repoRoot, '.orbit', 'tmp', 'security-tools');
const defaultToolsRoot = join(repoRoot, 'security-tools');

export function verifyHashedLock(source, { tool, version } = {}) {
  const packages = lockedPackages(source);
  if (!packages.length) throw new Error('Lock file has no package requirements.');
  if (tool && !packages.some(item => item.name.toLowerCase() === String(tool).toLowerCase() && item.version === version)) {
    throw new Error(`Lock file does not pin ${tool}==${version} with hashes.`);
  }
  return { packages: packages.length };
}

export async function provisionSecurityTestTool({ tool = 'semgrep', managedRoot = defaultManagedRoot, toolsRoot = defaultToolsRoot, env = process.env, platform = process.platform } = {}) {
  const installed = await installManagedSecurityTool({ tool, managedRoot, toolsRoot, env, platform, orbitVersion: JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version });
  console.log(`${tool} ${installed.version} installed in the reproducible Security test toolchain`);
  return installed;
}

function printUsage() {
  console.log('Usage: node scripts/provision-security-test-tools.mjs [--verify-lock] [--tool <semgrep|pip-audit>] [--managed-root <dir>]');
}

export async function main(argv = process.argv.slice(2)) {
  const verifyOnly = argv.includes('--verify-lock');
  const toolIndex = argv.indexOf('--tool');
  const tool = toolIndex >= 0 ? argv[toolIndex + 1] : 'semgrep';
  const managedIndex = argv.indexOf('--managed-root');
  const managedRoot = managedIndex >= 0 ? resolve(argv[managedIndex + 1]) : defaultManagedRoot;
  if (argv.includes('--help') || argv.includes('-h')) { printUsage(); return 0; }
  const catalog = loadSecurityToolCatalog({ toolsRoot: defaultToolsRoot, tool });
  const verified = verifyHashedLock(readFileSync(catalog.lockFile, 'utf8'), { tool, version: catalog.version });
  if (verifyOnly) { console.log(`OK ${verified.packages} hashed requirements; ${tool}==${catalog.version}`); return 0; }
  await provisionSecurityTestTool({ tool, managedRoot, toolsRoot: defaultToolsRoot });
  return 0;
}

const invoked = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(formatSecurityToolFailure({ reason: error.message || String(error) })); process.exitCode = error.code === 'python-missing' ? 2 : 1; }
}
