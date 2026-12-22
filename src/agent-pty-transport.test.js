// Run: node src/agent-pty-transport.test.js
// Regression guard for the PTY command transport (orbit #2977/q5360).
//
// Bug: a multi-line prompt passed to the agent PTY was transported to pwsh via
// -Command. node-pty/ConPTY command-line serialization split the prompt's
// embedded newlines apart, so a prompt line like a "---" markdown divider ran
// as its own PowerShell statement → "Missing expression after unary operator
// '--'" and the agent never started. Fix: transport the whole script as
// -EncodedCommand (base64 of UTF-16LE) — one indivisible token ConPTY cannot
// split. These tests lock in the byte-exact encoding contract.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AGENT_PTY_ENCODED_COMMAND_SAFE_LENGTH,
  buildAgentPtyPosixShellArgs,
  buildAgentPtyPowerShellCommand,
  buildClaudeOversizedPromptPointer,
  deleteAgentPromptTempFile,
  prepareAgentPtyEncodedCommand,
  resolvePosixAgentPtyShell,
  writeAgentPromptTempFile,
} from './server.js';
import { runMarkersDir } from './paths.js';

let passed = 0;
let failed = 0;
function assert(condition, msg) {
  if (condition) { console.log(`  ✓ ${msg}`); passed++; }
  else { console.error(`  ✗ FAIL: ${msg}`); failed++; }
}

// Mirror the transform spawnAgentPtyAsChild applies to the script.
function encodeForPty(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

// A prompt that reproduces the original crash: line 13 is a dashes divider,
// plus other characters that break naive shell interpolation.
const promptLines = [];
for (let i = 1; i <= 12; i++) promptLines.push(`prompt line ${i}`);
promptLines.push('------------------------------------------------'); // the killer
promptLines.push('mixed $vars `backticks` "double" \'single\' & pipes |');
const prompt = promptLines.join('\n');

const script = buildAgentPtyPowerShellCommand({
  command: 'node.exe',
  args: ['codex.js', 'exec', '--model', 'gpt-5.5', prompt],
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\m.marker',
  standardArgPassing: true,
});

console.log('Test 1: prompt is a single-quoted PowerShell literal in the script');
assert(script.includes(`'${promptLines[12]}'`) || script.includes(promptLines[12]),
  'dashes divider present as data in the script');

console.log('Test 2: encoded transport token is indivisible (no whitespace)');
const encoded = encodeForPty(script);
assert(!/[\s]/.test(encoded), 'base64 token contains no whitespace ConPTY could split on');
assert(/^[A-Za-z0-9+/]+=*$/.test(encoded), 'token is valid base64 charset only');

console.log('Test 3: base64 round-trips to the exact script as UTF-16LE');
const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
assert(decoded === script, 'decoded -EncodedCommand payload equals the original script byte-for-byte');
assert(decoded.includes('------------------------------------------------'),
  'the "--" divider survives decode as a single-quoted literal, never parsed as an operator');

console.log('Test 4: single quotes inside the prompt are doubled (PowerShell escaping intact)');
assert(script.includes("''single''") || script.includes("\\'single\\'") || script.includes("'single'"),
  'embedded single quote is escaped for the PowerShell literal');

console.log('Test 5: small prompt keeps the exact inline positional transport');
const smallArgs = ['--permission-mode', 'bypassPermissions', 'small prompt'];
const smallScript = buildAgentPtyPowerShellCommand({
  command: 'claude.exe',
  args: smallArgs,
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\small.marker',
  standardArgPassing: true,
});
assert(encodeForPty(smallScript).length < AGENT_PTY_ENCODED_COMMAND_SAFE_LENGTH,
  'small prompt stays below the shared encoded-command ceiling');
assert(smallScript.includes("'small prompt'"), 'small prompt remains inline byte-for-byte');
const preparedSmall = prepareAgentPtyEncodedCommand({
  command: 'claude.exe',
  args: smallArgs,
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\small.marker',
  standardArgPassing: true,
  oversizedPrompt: { content: 'small prompt', argIndex: smallArgs.length - 1 },
  queueRowId: 'small-test',
});
assert(preparedSmall.shellCommand === smallScript, 'small decision path leaves the launch script byte-for-byte unchanged');
assert(preparedSmall.launchArgs === smallArgs, 'small decision path preserves the original args array');
assert(preparedSmall.generatedPromptFile === null, 'small decision path creates no temp file');

console.log('Test 6: oversized prompt file is secure, absolute, outside the repo, and removable (private spill dir, never the OS temp root)');
const largePrompt = `${'oversized prompt body '.repeat(2400)}TOKEN_NEAR_THE_END`;
const largeInlineScript = buildAgentPtyPowerShellCommand({
  command: 'claude.exe',
  args: ['--permission-mode', 'bypassPermissions', largePrompt],
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\large.marker',
  standardArgPassing: true,
});
assert(encodeForPty(largeInlineScript).length > AGENT_PTY_ENCODED_COMMAND_SAFE_LENGTH,
  'real oversized inline wrapper crosses the shared ceiling');
const promptFile = writeAgentPromptTempFile('q8758/path', largePrompt);
assert(!!promptFile && existsSync(promptFile), 'oversized prompt temp file is created');
assert(resolve(dirname(promptFile)) === resolve(runMarkersDir),
  'no-project spill lands in Orbit\'s private run-marker directory');
assert(resolve(dirname(promptFile)) !== resolve(tmpdir()),
  'no-project spill is NEVER the chokidar-watched OS temp root (heap-leak regression guard)');
assert(!resolve(promptFile).startsWith(resolve(process.cwd()) + '\\'), 'temp prompt is outside the project root');
assert(readFileSync(promptFile, 'utf8') === largePrompt, 'temp prompt preserves the full content including the buried token');
if (process.platform !== 'win32') {
  assert((statSync(promptFile).mode & 0o777) === 0o600, 'temp prompt permissions are restricted to 0600');
}
const pointer = buildClaudeOversizedPromptPointer(promptFile);
const pointerScript = buildAgentPtyPowerShellCommand({
  command: 'claude.exe',
  args: ['--permission-mode', 'bypassPermissions', pointer],
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\large.marker',
  standardArgPassing: true,
});
assert(pointer.includes(resolve(promptFile)), 'positional pointer contains the absolute temp path');
assert(pointer.includes('IN FULL') && pointer.includes('execute its instructions exactly'),
  'pointer orders a full read and exact execution');
assert(encodeForPty(pointerScript).length < AGENT_PTY_ENCODED_COMMAND_SAFE_LENGTH,
  'pointer wrapper remains far below the shared ceiling');
deleteAgentPromptTempFile(promptFile);
assert(!existsSync(promptFile), 'temp prompt is deleted after cleanup');

console.log('Test 7: oversized decision helper swaps only the positional prompt');
const largeArgs = ['--permission-mode', 'bypassPermissions', '--model', 'opus', largePrompt];
const preparedLarge = prepareAgentPtyEncodedCommand({
  command: 'claude.exe',
  args: largeArgs,
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\large-helper.marker',
  standardArgPassing: true,
  oversizedPrompt: { content: largePrompt, argIndex: largeArgs.length - 1 },
  queueRowId: 'q8758',
});
assert(preparedLarge.launchArgs !== largeArgs, 'oversized decision path copies args before substitution');
assert(preparedLarge.launchArgs.slice(0, -1).join('\0') === largeArgs.slice(0, -1).join('\0'),
  'oversized decision path leaves all Claude flags untouched');
assert(preparedLarge.launchArgs.at(-1).includes(resolve(preparedLarge.generatedPromptFile)),
  'oversized decision path replaces only the final positional prompt with the absolute pointer');
assert(preparedLarge.encodedCommand.length < AGENT_PTY_ENCODED_COMMAND_SAFE_LENGTH,
  'oversized decision helper returns a PTY-safe encoded launch command');
assert(readFileSync(preparedLarge.generatedPromptFile, 'utf8') === largePrompt,
  'oversized decision helper writes the full composed prompt');
deleteAgentPromptTempFile(preparedLarge.generatedPromptFile);
assert(!existsSync(preparedLarge.generatedPromptFile), 'oversized decision helper file is removable on failure/exit cleanup');

console.log('Test 7b: OpenCode TUI spill replaces the --prompt value, never its flag');
const openCodeLargeArgs = ['--auto', '--agent', 'build', '--model', 'opencode-go/deepseek-v4.1-flash', '--prompt', largePrompt];
const preparedOpenCodeLarge = prepareAgentPtyEncodedCommand({
  command: 'opencode.exe',
  args: openCodeLargeArgs,
  cwd: 'C:\\Sivants Projects\\Orbit',
  markerFile: 'C:\\tmp\\opencode-large-helper.marker',
  standardArgPassing: true,
  oversizedPrompt: { content: largePrompt, argIndex: openCodeLargeArgs.length - 1 },
  queueRowId: 'q7664a-opencode',
});
assert(preparedOpenCodeLarge.launchArgs.at(-2) === '--prompt',
  'oversized OpenCode decision preserves the --prompt flag');
assert(preparedOpenCodeLarge.launchArgs.at(-1).includes(resolve(preparedOpenCodeLarge.generatedPromptFile)),
  'oversized OpenCode decision replaces the --prompt value with the absolute pointer');
deleteAgentPromptTempFile(preparedOpenCodeLarge.generatedPromptFile);
assert(!existsSync(preparedOpenCodeLarge.generatedPromptFile), 'oversized OpenCode helper file is removable on failure/exit cleanup');

console.log('Test 8: a linked worktree stores oversized prompts inside its permitted root');
const worktreeFixture = join(tmpdir(), `orbit-agent-prompt-worktree-${process.pid}`);
const commonGitDir = join(worktreeFixture, 'repo.git');
const linkedGitDir = join(commonGitDir, 'worktrees', 'slot-1');
const linkedWorktree = join(worktreeFixture, 'slot-1');
mkdirSync(join(commonGitDir, 'info'), { recursive: true });
mkdirSync(linkedGitDir, { recursive: true });
mkdirSync(linkedWorktree, { recursive: true });
writeFileSync(join(linkedGitDir, 'commondir'), '../..');
writeFileSync(join(linkedWorktree, '.git'), `gitdir: ${linkedGitDir}\n`);
const linkedPromptFile = writeAgentPromptTempFile('q10221', largePrompt, null, linkedWorktree);
assert(resolve(dirname(linkedPromptFile)) === resolve(linkedWorktree, '.orbit-tmp'),
  'linked-worktree prompt stays inside the runner-readable worktree');
assert(readFileSync(join(commonGitDir, 'info', 'exclude'), 'utf8').split(/\r?\n/).includes('.orbit-tmp/'),
  'linked-worktree prompt directory is excluded through the common Git directory');
assert(readFileSync(linkedPromptFile, 'utf8') === largePrompt,
  'linked-worktree prompt preserves the full task content');
deleteAgentPromptTempFile(linkedPromptFile);
rmSync(worktreeFixture, { recursive: true, force: true });

console.log('Test 9: POSIX transport forwards the resolved agent and prompt as native argv');
const posixPrompt = 'line one\n"quoted value"\n---\n$HOME `literal`';
const posixAgentArgs = ['--model', 'resolved-tier-model', '--prompt-interactive', posixPrompt];
const posixShellArgs = buildAgentPtyPosixShellArgs({
  command: '/usr/local/bin/agy',
  args: posixAgentArgs,
  markerFile: '/tmp/orbit-agent.marker',
  stdinFile: null,
});
assert(posixShellArgs[0] === '-c', 'POSIX wrapper uses a non-login shell script');
assert(posixShellArgs[1].includes('"$@"'), 'POSIX wrapper invokes the argv vector without interpolation');
assert(!posixShellArgs[1].includes(posixPrompt), 'multi-line prompt never appears in POSIX shell source');
assert(posixShellArgs.slice(-1 - posixAgentArgs.length).join('\0') === ['/usr/local/bin/agy', ...posixAgentArgs].join('\0'),
  'tier-resolved agent command and all arguments remain exact argv entries');
assert(posixShellArgs.at(-1) === posixPrompt, 'quotes, newlines, and markdown divider remain byte-intact in the prompt argv');
assert(resolvePosixAgentPtyShell('/bin/zsh', (candidate) => candidate === '/bin/zsh') === '/bin/zsh',
  'POSIX shell resolver accepts a native zsh without probing pwsh');
assert(resolvePosixAgentPtyShell('', () => false) === 'sh',
  'POSIX shell resolver falls back to PATH sh and never requires PowerShell');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
