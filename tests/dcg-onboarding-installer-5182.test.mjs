import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const main = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} not found`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${endMarker} not found after ${startMarker}`);
  return source.slice(start, end);
}

const install = section(main, 'function _runDcgOnboardingInstall', 'async function _detectAndPersistCodingAgents');
const windowsBranch = section(install, "if (process.platform === 'win32')", "if (process.platform !== 'darwin'");
const unixBranch = install.slice(install.indexOf("if (process.platform !== 'darwin'"));

test('DCG onboarding installers are fetched from the pinned v0.6.5 tag', () => {
  assert.match(main, /DCG_INSTALLER_URL = 'https:\/\/raw\.githubusercontent\.com\/Dicklesworthstone\/destructive_command_guard\/v0\.6\.5\/install\.ps1'/);
  assert.match(main, /DCG_SHELL_INSTALLER_URL = 'https:\/\/raw\.githubusercontent\.com\/Dicklesworthstone\/destructive_command_guard\/v0\.6\.5\/install\.sh'/);
  assert.doesNotMatch(main, /destructive_command_guard\/main\/install\.(?:ps1|sh)/);
});

test('Windows DCG onboarding keeps the existing selective PowerShell installer path', () => {
  assert.match(windowsBranch, /DCG_INSTALLER_URL/);
  assert.match(windowsBranch, /-NoConfigure/);
  assert.match(windowsBranch, /Configure-ClaudeHook/);
  assert.match(windowsBranch, /Configure-CodexHook/);
  assert.match(windowsBranch, /Configure-GeminiHook/);
});

test('macOS and Linux DCG onboarding pipes the documented installer and lets it configure detected agents', () => {
  assert.ok(unixBranch.includes(
    "curl -fsSL '${DCG_SHELL_INSTALLER_URL}' | bash -s -- --easy-mode --verify --version '${DCG_ONBOARDING_VERSION}'",
  ));
  assert.doesNotMatch(unixBranch, /\. <\(curl/);
  assert.doesNotMatch(unixBranch, /--no-configure/);
  assert.doesNotMatch(unixBranch, /configure_(?:claude_code|codex|gemini)/);
});

test('macOS and Linux DCG onboarding validates the installer exit and executable while preserving diagnostics', () => {
  assert.match(unixBranch, /set -o pipefail/);
  assert.match(unixBranch, /install_status=\$\?/);
  assert.match(unixBranch, /\[ ! -x \"\$dcg_bin\" \]/);
  assert.match(unixBranch, /allowed\.has\('antigravity'\) \? '\"\$dcg_bin\" install --agy'/);
  assert.match(unixBranch, /output \+= chunk/);
  assert.match(unixBranch, /output\.slice\(-6000\)\.trim\(\)/);
});
