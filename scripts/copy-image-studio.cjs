#!/usr/bin/env node
// Pre-build script: copies Image Studio server files into resources/image-studio/
// IS is expected to live alongside orbit: ../Image Studio/ (sibling project directory)
// Run automatically as part of the prebuild step.

const { execSync } = require('../src/managed-child-process.cjs');
const fs = require('fs');
const path = require('path');

const ORBIT_ROOT = path.resolve(__dirname, '..');
const IS_SRC = path.resolve(ORBIT_ROOT, '..', 'Image Studio');
const IS_DEST = path.join(ORBIT_ROOT, 'resources', 'image-studio');

// Server-side files to copy from IS root (excludes Electron/build artifacts)
const ROOT_FILES = [
  'server.js',
  'fal-adapter.js',
  'world-labs-adapter.js',
  'blockade-adapter.js',
  'r2-adapter.js',
  'characters.js',
  'package.json',
  'package-lock.json',
];

const ROOT_DIRS = ['renderer'];

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

if (!fs.existsSync(IS_SRC)) {
  console.warn(`[copy-image-studio] Image Studio not found at ${IS_SRC} — skipping bundle step`);
  process.exit(0);
}

console.log(`[copy-image-studio] Copying IS server files from ${IS_SRC}`);

// Clean destination
if (fs.existsSync(IS_DEST)) {
  fs.rmSync(IS_DEST, { recursive: true, force: true });
}
fs.mkdirSync(IS_DEST, { recursive: true });

// Copy root files
for (const file of ROOT_FILES) {
  const srcFile = path.join(IS_SRC, file);
  if (fs.existsSync(srcFile)) {
    fs.copyFileSync(srcFile, path.join(IS_DEST, file));
    console.log(`  copied ${file}`);
  } else {
    console.warn(`  skipped ${file} (not found)`);
  }
}

// Copy directories
for (const dir of ROOT_DIRS) {
  const srcDir = path.join(IS_SRC, dir);
  if (fs.existsSync(srcDir)) {
    copyDir(srcDir, path.join(IS_DEST, dir));
    console.log(`  copied ${dir}/`);
  } else {
    console.warn(`  skipped ${dir}/ (not found)`);
  }
}

// Install production dependencies
console.log('[copy-image-studio] Running npm install --production in resources/image-studio/');
try {
  execSync('npm install --production --prefer-offline', {
    cwd: IS_DEST,
    stdio: 'inherit',
    timeout: 120000,
  });
  console.log('[copy-image-studio] Done.');
} catch (err) {
  console.error(`[copy-image-studio] npm install failed: ${err.message}`);
  process.exit(1);
}
