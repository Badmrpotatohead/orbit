import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const landingRoot = path.resolve(__dirname, '..');
const docsDir = path.resolve(landingRoot, 'orbit-docs');
const distDir = path.resolve(docsDir, 'dist');
const publicDocsDir = path.resolve(landingRoot, 'public', 'docs');

function run(cmd, cwd) {
  console.log(`[embed-docs] $ ${cmd} (cwd: ${cwd})`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

// 1. Verify docs dir exists
if (!fs.existsSync(docsDir)) {
  console.error(`[embed-docs] ERROR: orbit-docs not found at ${docsDir}`);
  process.exit(1);
}

// 1b. Refresh the public Glossary + Atlas data from its source markdown, so a
// source edit reaches the website through an ordinary deploy instead of waiting
// for someone to remember to run the generator. Both scripts use only Node
// built-ins, so they run before any install. If the repository root is not
// present (landing built standalone), keep the committed JSON and carry on.
const repoRoot = path.resolve(landingRoot, '..');
const dataBuilder = path.resolve(repoRoot, 'scripts', 'build-public-docs-data.mjs');
const dataValidator = path.resolve(repoRoot, 'scripts', 'validate-public-docs-data.mjs');

if (fs.existsSync(dataBuilder)) {
  console.log('[embed-docs] Refreshing public Glossary + Atlas data...');
  run(`node ${JSON.stringify(dataBuilder)}`, repoRoot);
  if (fs.existsSync(dataValidator)) {
    run(`node ${JSON.stringify(dataValidator)}`, repoRoot);
  }
} else {
  console.warn('[embed-docs] Repository root not available; using the committed public docs data as-is.');
}

// 2. Install docs deps
const lockfile = path.resolve(docsDir, 'package-lock.json');
const installCmd = fs.existsSync(lockfile) ? 'npm ci' : 'npm install';
console.log(`[embed-docs] Installing docs dependencies (${installCmd})...`);
run(installCmd, docsDir);

// 3. Build docs
console.log('[embed-docs] Building docs...');
run('npm run build', docsDir);

// 4. Delete public/docs if it exists
if (fs.existsSync(publicDocsDir)) {
  console.log(`[embed-docs] Removing existing ${publicDocsDir}...`);
  fs.rmSync(publicDocsDir, { recursive: true, force: true });
}

// 5. Copy orbit-docs/dist -> public/docs
console.log(`[embed-docs] Copying ${distDir} -> ${publicDocsDir}...`);
fs.cpSync(distDir, publicDocsDir, { recursive: true });

console.log('[embed-docs] Done. Docs embedded at public/docs/');
