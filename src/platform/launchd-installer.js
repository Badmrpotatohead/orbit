// ============================================================
// Orbit — macOS launchd Service Installer for Wake Receiver
// ============================================================
// Writes a launchd plist to ~/Library/LaunchAgents/ so the wake
// receiver runs at login. Must be explicitly called — never
// auto-installed.
//
// After writing: launchctl load <plistPath>
// To remove:     launchctl unload <plistPath> && rm <plistPath>

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { logsDir } from '../paths.js';

const LABEL = 'com.sivants.orbit-wake';

/**
 * Find a usable node binary on the system.
 * launchd doesn't inherit $PATH, so we search known locations.
 */
function findNodeBin() {
  const candidates = [
    '/opt/homebrew/bin/node',   // Apple Silicon Homebrew
    '/usr/local/bin/node',      // Intel Homebrew / nvm default
    join(homedir(), '.volta', 'bin', 'node'),  // Volta
    join(homedir(), '.nvm', 'versions', 'node', 'current', 'bin', 'node'),
    '/usr/bin/node',            // system (rare)
  ];
  for (const p of candidates) {
    try { if (existsSync(p)) return p; } catch { /* skip */ }
  }
  return '/opt/homebrew/bin/node'; // best guess — Apple Silicon
}

/**
 * Resolve the wake-receiver script path.
 * - Inside a packaged .app: it's an extraResource → process.resourcesPath/wake-receiver.js
 * - In dev (running from source): wake-receiver/index.js relative to orbitPath
 * @param {string} orbitPath — root of the Orbit installation
 */
function findWakeScript(orbitPath) {
  // Packaged app: electron-builder puts it in Resources/
  if (process.resourcesPath) {
    const packed = join(process.resourcesPath, 'wake-receiver.js');
    if (existsSync(packed)) return packed;
  }
  // Dev / CLI: wake-receiver/index.js at repo root
  const dev = join(orbitPath, 'wake-receiver', 'index.js');
  if (existsSync(dev)) return dev;
  // Fallback
  return join(orbitPath, 'wake-receiver', 'index.js');
}

/**
 * Generate the launchd plist XML for the wake receiver.
 * @param {string} orbitPath — root of the Orbit installation
 * @returns {string} plist XML
 */
export function getLaunchdPlist(orbitPath) {
  const nodeBin    = findNodeBin();
  const wakeScript = findWakeScript(orbitPath);
  const logPath    = join(logsDir, 'wake-receiver.log');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${wakeScript}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>`;
}

/**
 * Write the launchd plist to ~/Library/LaunchAgents/.
 * Does NOT call `launchctl load` — the caller is responsible.
 * @param {string} orbitPath — root of the Orbit installation
 * @returns {string} path to the written plist file
 */
export function installWakeService(orbitPath) {
  const plistDir  = join(homedir(), 'Library', 'LaunchAgents');
  const plistPath = join(plistDir, `${LABEL}.plist`);
  mkdirSync(plistDir, { recursive: true });
  writeFileSync(plistPath, getLaunchdPlist(orbitPath), 'utf8');
  console.log(`Wake receiver plist written to: ${plistPath}`);
  console.log(`To activate: launchctl load ${plistPath}`);
  return plistPath;
}
