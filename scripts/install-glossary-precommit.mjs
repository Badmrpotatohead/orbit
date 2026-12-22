// ============================================================
// Orbit Glossary — pre-commit hook installer (#1853d)
// ============================================================
//
// Installs `.git/hooks/pre-commit` so commits that touch glossary
// sources (corpus markdown, ESM sources under src/glossary/) but
// forget to regenerate glossary.json / glossary-runtime.js are
// rejected with a clear message.
//
// Usage:
//   node scripts/install-glossary-precommit.mjs        # install
//   node scripts/install-glossary-precommit.mjs --check # report status
//
// Idempotent: if the hook already contains the marker line below,
// it's left alone. If a different (non-Orbit) hook is already
// installed, this script refuses to overwrite and explains how to
// merge manually.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const HOOK_PATH = path.join(PROJECT_ROOT, '.git', 'hooks', 'pre-commit');
const MARKER = '# >>> ORBIT GLOSSARY FRESHNESS HOOK >>>';
const END_MARKER = '# <<< END ORBIT GLOSSARY FRESHNESS HOOK <<<';

const HOOK_BODY = `#!/bin/sh
${MARKER}
# Installed by scripts/install-glossary-precommit.mjs (#1853d)
# Aborts the commit when glossary.json or glossary-runtime.js is
# stale relative to the corpus or ESM sources. Only runs when a
# glossary-relevant file is staged so unrelated commits stay fast.

if git diff --cached --name-only --diff-filter=ACMR | grep -qE '^(src/glossary/|context/orbit-glossary-v1\\.md|src/modules/glossary-(runtime|ui)\\.js)'; then
  echo "[orbit:glossary] checking artifact freshness..."
  node src/glossary/build-data.js --check
  rc=$?
  if [ $rc -ne 0 ]; then
    echo ""
    echo "[orbit:glossary] glossary.json is stale."
    echo "[orbit:glossary] Run: node src/glossary/build-data.js"
    echo "[orbit:glossary] Then re-stage src/glossary/data/glossary.json and commit."
    exit 1
  fi
  node src/glossary/build-bundle.js --check
  rc=$?
  if [ $rc -ne 0 ]; then
    echo ""
    echo "[orbit:glossary] glossary-runtime.js is stale."
    echo "[orbit:glossary] Run: node src/glossary/build-bundle.js"
    echo "[orbit:glossary] Then re-stage src/modules/glossary-runtime.js and commit."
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
  } catch (_err) {
    // file doesn't exist
  }
  // eslint-disable-next-line no-console
  console.log(
    `[orbit:glossary] pre-commit hook: ${exists ? 'present' : 'absent'}, glossary block ${installed ? 'INSTALLED' : 'NOT installed'}`
  );
  return { exists, installed };
}

async function install() {
  // Make sure .git/hooks exists.
  try {
    await fs.mkdir(path.dirname(HOOK_PATH), { recursive: true });
  } catch (_err) {
    /* ignored */
  }

  let existing = '';
  try {
    existing = await fs.readFile(HOOK_PATH, 'utf8');
  } catch (_err) {
    /* no existing hook */
  }

  if (existing.includes(MARKER)) {
    // eslint-disable-next-line no-console
    console.log(
      `[orbit:glossary] pre-commit hook already has the freshness block — nothing to do.`
    );
    return;
  }

  if (existing && existing.trim().length > 0) {
    // Don't clobber another hook silently.
    // eslint-disable-next-line no-console
    console.error(
      `[orbit:glossary] ERROR: ${HOOK_PATH} already exists and is not managed by Orbit.\n` +
        `Append the following block manually before #!/bin/sh exits:\n\n${HOOK_BODY}\n` +
        `Or back up the existing hook, delete it, and re-run this installer.`
    );
    process.exit(1);
  }

  await fs.writeFile(HOOK_PATH, HOOK_BODY, 'utf8');
  // chmod +x — ignored on Windows but matters on POSIX.
  try {
    await fs.chmod(HOOK_PATH, 0o755);
  } catch (_err) {
    /* ignored on win32 */
  }
  // eslint-disable-next-line no-console
  console.log(`[orbit:glossary] pre-commit hook installed at ${HOOK_PATH}`);
}

const args = new Set(process.argv.slice(2));
if (args.has('--check') || args.has('--status')) {
  await statusOnly();
} else {
  await install();
}
