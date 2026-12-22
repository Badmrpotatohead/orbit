#!/usr/bin/env node
// ============================================================
// Orbit — Install Cloudflare Tunnel as System Service
// ============================================================
// Windows: Writes config.yml + copies credentials to LocalSystem
//          profile path, then runs `cloudflared service install`.
//          Must be run as Administrator.
// macOS:   Writes a launchd plist to ~/Library/LaunchAgents/ and
//          loads it via launchctl. No root required.
// Linux:   Not yet implemented.

import { execSync } from '../src/managed-child-process.js';
import { mkdirSync, writeFileSync, copyFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ── Paths ────────────────────────────────────────────────────
const LOCAL_SYSTEM_CF = process.platform === 'win32'
  ? 'C:\\Windows\\System32\\config\\systemprofile\\.cloudflared'
  : null; // Only used on Windows
const USER_CF = join(homedir(), '.cloudflared');

// ── Discover tunnel ID ───────────────────────────────────────
function findTunnelId() {
  // Look for a .json credentials file in user's .cloudflared dir
  if (!existsSync(USER_CF)) {
    console.error('[FAIL] No .cloudflared directory found at', USER_CF);
    console.error('       Run `cloudflared tunnel create <name>` first.');
    process.exit(1);
  }
  const files = readdirSync(USER_CF).filter(f => /^[0-9a-f-]{36}\.json$/.test(f));
  if (files.length === 0) {
    console.error('[FAIL] No tunnel credentials file found in', USER_CF);
    console.error('       Run `cloudflared tunnel create <name>` first.');
    process.exit(1);
  }
  // Use the first one found (most installs have exactly one)
  const tunnelId = files[0].replace('.json', '');
  console.log(`[OK] Found tunnel ID: ${tunnelId}`);
  return tunnelId;
}

// ── Ingress config (shared) ──────────────────────────────────
function ingressConfig(tunnelId, credsPath) {
  return `tunnel: ${tunnelId}
credentials-file: ${credsPath}

ingress:
  - hostname: orbit.sivants.com
    path: /wake/restart
    service: http://localhost:4854
  - hostname: orbit.sivants.com
    path: /wake
    service: http://localhost:4854
  - hostname: orbit.sivants.com
    service: http://localhost:4853
  - service: http_status:404
`;
}

// ── Windows install ──────────────────────────────────────────
function installWindows() {
  console.log('=== Orbit: Install Cloudflare Tunnel Service (Windows) ===\n');

  const tunnelId = findTunnelId();
  const credsSrc = join(USER_CF, `${tunnelId}.json`);

  // 1. Create LocalSystem .cloudflared directory
  console.log(`[1/4] Creating ${LOCAL_SYSTEM_CF} ...`);
  mkdirSync(LOCAL_SYSTEM_CF, { recursive: true });
  console.log('      Done.');

  // 2. Write config.yml
  const credsPath = `${LOCAL_SYSTEM_CF}\\${tunnelId}.json`;
  const configPath = join(LOCAL_SYSTEM_CF, 'config.yml');
  console.log(`[2/4] Writing config.yml to ${configPath} ...`);
  writeFileSync(configPath, ingressConfig(tunnelId, credsPath), 'utf8');
  console.log('      Done. Ingress order: /wake/restart + /wake → 4854, catch-all → 4853, 404 fallback.');

  // 3. Copy credentials .json
  const credsDst = join(LOCAL_SYSTEM_CF, `${tunnelId}.json`);
  console.log(`[3/4] Copying credentials to ${credsDst} ...`);
  if (!existsSync(credsSrc)) {
    console.error(`[FAIL] Credentials file not found: ${credsSrc}`);
    process.exit(1);
  }
  copyFileSync(credsSrc, credsDst);
  console.log('      Done.');

  // 4. Install the Windows Service
  console.log('[4/4] Running `cloudflared service install` ...');
  try {
    execSync('cloudflared service install', { stdio: 'inherit', timeout: 30000, windowsHide: true });
  } catch (err) {
    console.error('[WARN] cloudflared service install returned an error (may already be installed).');
  }

  // Verify
  console.log('\n--- Verifying service installation ---');
  try {
    const out = execSync('sc query cloudflared', { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (out.includes('cloudflared')) {
      console.log('[OK] Cloudflare Tunnel service is registered.');
      console.log(out.trim());
    } else {
      console.error('[FAIL] sc query did not find cloudflared service.');
      process.exit(1);
    }
  } catch (err) {
    console.error('[FAIL] sc query cloudflared failed:', err.message);
    process.exit(1);
  }

  console.log('\n=== Cloudflare Tunnel service installed successfully. ===');
}

// ── macOS install (launchd) ──────────────────────────────────
function installMac() {
  console.log('=== Orbit: Install Cloudflare Tunnel Service (macOS) ===\n');

  const tunnelId = findTunnelId();
  const credsSrc = join(USER_CF, `${tunnelId}.json`);
  if (!existsSync(credsSrc)) {
    console.error(`[FAIL] Credentials file not found: ${credsSrc}`);
    process.exit(1);
  }

  // 1. Write config.yml to user's .cloudflared
  const credsPath = join(USER_CF, `${tunnelId}.json`);
  const configPath = join(USER_CF, 'config.yml');
  console.log(`[1/3] Writing config.yml to ${configPath} ...`);
  writeFileSync(configPath, ingressConfig(tunnelId, credsPath), 'utf8');
  console.log('      Done.');

  // 2. Write launchd plist
  const LABEL = 'com.sivants.orbit.tunnel';
  const plistDir = join(homedir(), 'Library', 'LaunchAgents');
  const plistPath = join(plistDir, `${LABEL}.plist`);
  mkdirSync(plistDir, { recursive: true });

  // Find cloudflared binary
  let cfBin = 'cloudflared';
  try {
    cfBin = execSync('which cloudflared', { encoding: 'utf8', timeout: 5000 }).trim();
  } catch { /* use bare name */ }

  const logDir = join(homedir(), '.orbit', 'logs');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, 'tunnel.log');

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${cfBin}</string>
    <string>tunnel</string>
    <string>--config</string>
    <string>${configPath}</string>
    <string>run</string>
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

  console.log(`[2/3] Writing launchd plist to ${plistPath} ...`);
  writeFileSync(plistPath, plist, 'utf8');
  console.log('      Done.');

  // 3. Load the service
  console.log('[3/3] Loading service via launchctl ...');
  try {
    // Unload first in case it's already loaded (ignore errors)
    try { execSync(`launchctl unload ${plistPath}`, { stdio: 'ignore', timeout: 5000 }); } catch { /* ok */ }
    execSync(`launchctl load ${plistPath}`, { stdio: 'inherit', timeout: 10000 });
    console.log('[OK] Cloudflare Tunnel service loaded.');
  } catch (err) {
    console.error(`[WARN] launchctl load failed: ${err.message}`);
    console.error(`       Try manually: launchctl load ${plistPath}`);
  }

  console.log('\n=== Cloudflare Tunnel service installed successfully. ===');
}

// ── Main ─────────────────────────────────────────────────────
function main() {
  if (process.platform === 'win32') {
    installWindows();
  } else if (process.platform === 'darwin') {
    installMac();
  } else {
    console.error('Cloudflare Tunnel service install is only supported on Windows and macOS.');
    console.error('For Linux, use systemd: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/tunnel-guide/');
    process.exit(1);
  }
}

main();
