// ============================================================
// Orbit MCP schema-version pre-commit hook installer
// ============================================================
//
// Installs a pre-commit block that warns when staged `*.mcp.ts` files change
// without a matching `schema-version.json` update. This keeps MCP tool schema
// bumps explicit when signatures change.
//
// Usage:
//   node scripts/install-mcp-schema-precommit.mjs        # install
//   node scripts/install-mcp-schema-precommit.mjs --check # report status

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const HOOK_PATH = path.join(PROJECT_ROOT, '.git', 'hooks', 'pre-commit');
const MARKER = '# >>> ORBIT MCP SCHEMA VERSION HOOK >>>';
const END_MARKER = '# <<< END ORBIT MCP SCHEMA VERSION HOOK <<<'; 

const HOOK_BODY = `\n${MARKER}
# Installed by scripts/install-mcp-schema-precommit.mjs
# Warns when staged *.mcp.ts files change without a matching schema-version.json update.

if git diff --cached --name-only --diff-filter=ACMR | grep -qE '(^|/)[^/]+\\.mcp\\.ts$'; then
  if ! git diff --cached --name-only --diff-filter=ACMR | grep -qE '^schema-version\\.json$'; then
    echo "[orbit:mcp-schema] MCP tool schema files changed without schema-version.json."
    echo "[orbit:mcp-schema] Bump schema-version.json before committing the MCP change."
    exit 1
  fi
fi
${END_MARKER}
`;

async function statusOnly() {
  let exists = false;
  let installed = false;
  try {
    const existing = await fs.readFile(HOOK_PATH, 'utf8');
    exists = true;
    installed = existing.includes(MARKER);
  } catch {
    // file doesn't exist
  }
  console.log(
    `[orbit:mcp-schema] pre-commit hook: ${exists ? 'present' : 'absent'}, schema block ${installed ? 'INSTALLED' : 'NOT installed'}`
  );
}

async function install() {
  await fs.mkdir(path.dirname(HOOK_PATH), { recursive: true });

  let existing = '';
  try {
    existing = await fs.readFile(HOOK_PATH, 'utf8');
  } catch {
    // no existing hook
  }

  if (existing.includes(MARKER)) {
    console.log('[orbit:mcp-schema] pre-commit hook already has the schema block — nothing to do.');
    return;
  }

  if (existing && existing.trim().length > 0) {
    if (!existing.includes('# >>> ORBIT GLOSSARY FRESHNESS HOOK >>>')) {
      console.error(
        `[orbit:mcp-schema] ERROR: ${HOOK_PATH} already exists and is not managed by Orbit.\n` +
          `Merge the following block manually into the existing hook:\n\n${HOOK_BODY}`
      );
      process.exit(1);
    }
    await fs.writeFile(HOOK_PATH, `${existing.replace(/\s*$/, '')}\n${HOOK_BODY.trimStart()}`, 'utf8');
  } else {
    await fs.writeFile(HOOK_PATH, `#!/bin/sh${HOOK_BODY}`, 'utf8');
  }

  try {
    await fs.chmod(HOOK_PATH, 0o755);
  } catch {
    // ignored on win32
  }
  console.log(`[orbit:mcp-schema] pre-commit hook installed at ${HOOK_PATH}`);
}

const args = new Set(process.argv.slice(2));
if (args.has('--check') || args.has('--status')) {
  await statusOnly();
} else {
  await install();
}
