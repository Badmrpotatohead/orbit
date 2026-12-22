#!/usr/bin/env node
// ============================================================
// Orbit — Install Wake Receiver as Platform Service
// ============================================================
// Windows: Uses sc create to register wake-receiver.exe as a
//          Windows service. Must be run as Administrator.
// macOS:   Writes a launchd plist to ~/Library/LaunchAgents/.
//          Prints launchctl load command — does NOT auto-load.

import { execSync } from '../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// When running from installer, exe is in process.resourcesPath
// When running from dev, look in dist/
const resourcesPath = process.resourcesPath || join(process.cwd(), 'dist');
const exePath = join(resourcesPath, 'wake-receiver.exe');
const logDir = join(homedir(), '.orbit', 'logs');

function installWindows() {
  console.log('=== Orbit: Install Wake Receiver Service (Windows) ===\n');

  if (!existsSync(exePath)) {
    console.error(`[FAIL] wake-receiver.exe not found at: ${exePath}`);
    process.exit(1);
  }

  // Install using sc create (no node-windows dependency needed at install time)
  console.log(`[1/2] Installing service from ${exePath} ...`);
  try {
    execSync(
      `sc create "Orbit Wake Receiver" binPath= "${exePath}" start= auto DisplayName= "Orbit Wake Receiver"`,
      { stdio: 'inherit', timeout: 15000 }
    );
    console.log('      Service created.');
  } catch (err) {
    console.error('[WARN] sc create failed (may already exist):', err.message);
  }

  // Start the service
  try {
    execSync('sc start "Orbit Wake Receiver"', { stdio: 'inherit', timeout: 15000 });
    console.log('      Service started.');
  } catch {
    console.log('      Service may already be running.');
  }

  // Verify
  console.log('\n[2/2] Verifying service ...');
  try {
    const out = execSync('sc query "Orbit Wake Receiver"', { encoding: 'utf8', timeout: 10000 });
    if (out.includes('Orbit Wake Receiver')) {
      console.log('[OK] Orbit Wake Receiver service is registered.');
      console.log(out.trim());
    } else {
      console.error('[FAIL] Service not found in sc query output.');
      process.exit(1);
    }
  } catch (err) {
    console.error('[FAIL] sc query failed:', err.message);
    process.exit(1);
  }

  console.log('\n=== Wake Receiver service installed successfully. ===');
}

async function installMac() {
  console.log('=== Orbit: Install Wake Receiver Service (macOS) ===\n');

  const orbitRoot = join(__dirname, '..');
  const { installWakeService } = await import('../src/platform/launchd-installer.js');
  const plistPath = installWakeService(orbitRoot);

  console.log(`\n[OK] Plist written. To activate now, run:`);
  console.log(`  launchctl load ${plistPath}\n`);
  console.log('=== Wake Receiver plist installed successfully. ===');
}

async function installLinux() {
  console.log('=== Orbit: Install Wake Receiver Service (Linux, systemd --user) ===\n');

  const orbitRoot = join(__dirname, '..');
  const { installWakeService, WAKE_UNIT_NAME } = await import('../src/platform/systemd-user-installer.js');
  const unitPath = installWakeService(orbitRoot);
  console.log(`[1/2] Unit written to ${unitPath}`);

  console.log('[2/2] Enabling and starting it ...');
  try {
    execSync('systemctl --user daemon-reload', { stdio: 'inherit', timeout: 15000 });
    execSync(`systemctl --user enable --now ${WAKE_UNIT_NAME}`, { stdio: 'inherit', timeout: 15000 });
    console.log('[OK] Wake receiver service is running.');
  } catch (err) {
    console.error(`[WARN] systemctl --user failed: ${err.message}`);
    console.error(`       Try manually: systemctl --user enable --now ${WAKE_UNIT_NAME}`);
  }
  console.log('\n=== Wake Receiver service installed. ===');
}

function main() {
  if (process.platform === 'win32') {
    installWindows();
  } else if (process.platform === 'darwin') {
    installMac().catch(err => {
      console.error('[FAIL]', err.message);
      process.exit(1);
    });
  } else if (process.platform === 'linux') {
    installLinux().catch(err => {
      console.error('[FAIL]', err.message);
      process.exit(1);
    });
  } else {
    console.error('Wake receiver service install is only supported on Windows, macOS and Linux.');
    process.exit(1);
  }
}

main();
