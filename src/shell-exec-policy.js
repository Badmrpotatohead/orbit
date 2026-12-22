import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { quotePowerShellLiteral } from './utils/shell.js';

const READ_ONLY_COMMANDS = [
  'git status', 'git log', 'git diff', 'git show',
  'git stash show', 'git stash list',
  'git branch', 'git remote -v',
  'grep', 'rg',
  'ls', 'dir', 'cat', 'type',
  'pwd', 'echo',
  'where', 'where.exe',
  'node --version', 'npm --version',
];

const MAC_READ_ONLY_COMMANDS = [
  'cat',
  'ls',
  'grep',
  'rg',
  'pwd',
  'echo',
  'test -f',
  'date',
];

const POWERSHELL_READ_CMDLETS = [
  'Get-Content',
  'Select-String',
  'Get-ChildItem',
  'Get-Location',
  'Test-Path',
  'Get-Date',
  'Get-Process',
  'Get-Service',
  'Get-Item',
  'Get-ItemProperty',
  'Get-Command',
  'Get-Module',
  'Get-PSDrive',
  'Get-Host',
  'Get-Variable',
  'Get-History',
  'Get-Alias',
  'Get-Culture',
  'Get-TimeZone',
  'Measure-Command',
];

const POWERSHELL_SAFE_PIPE_TARGETS = [
  'Select-Object',
  'Sort-Object',
  'Measure-Object',
  'Format-List',
  'Format-Table',
  'Out-String',
  'ConvertTo-Json',
  'Select-String',
];

const POWERSHELL_BLOCKED_PIPE_TARGETS = ['Where-Object', 'ForEach-Object'];
const PS_READ_CMDLET_SET = new Set(POWERSHELL_READ_CMDLETS.map(cmd => cmd.toLowerCase()));
const PS_PIPE_TARGET_SET = new Set(POWERSHELL_SAFE_PIPE_TARGETS.map(cmd => cmd.toLowerCase()));
const PS_BLOCKED_PIPE_TARGET_SET = new Set(POWERSHELL_BLOCKED_PIPE_TARGETS.map(cmd => cmd.toLowerCase()));
const PS_PATH_TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)|^\.\.$/;
const SHELL_EXEC_FORBIDDEN_PS_RE = /\b(?:Remove-Item|rm|del|erase|rmdir|rd|format|Set-Content|Add-Content|Out-File|New-Item|Move-Item|Rename-Item|Copy-Item|Start-Process|Stop-Process|Invoke-Expression|iex)\b/i;
const SHELL_EXEC_FORBIDDEN_POSIX_COMMANDS = new Set(['rm', 'mv', 'chmod', 'chown', 'sudo', 'curl', 'wget', 'scp', 'rsync', 'dd', 'mkfs', 'rmdir', 'mkdir', 'touch', 'tee', 'cp', 'install', 'truncate', 'python', 'python3', 'perl', 'ruby', 'sh', 'bash', 'zsh']);
const SHELL_EXEC_POWERSHELL_RE = /^powershell(?:\.exe)?\s+-Command\s+"([\s\S]*)"\s*$/i;
// node accepts flags that evaluate caller-supplied code or preload arbitrary
// modules. Permitting bare `node <args>` therefore hands out full RCE and
// defeats every other restriction in this file (e.g.
// `node -e "require('child_process').execSync(...)"`). Reject them explicitly.
const NODE_CODE_EXEC_FLAGS = [
  '-e', '--eval',
  '-p', '--print',
  '-r', '--require',
  '--import',
  '--loader', '--experimental-loader',
  '--input-type',
];
const NODE_CODE_EXEC_FLAG_SET = new Set(NODE_CODE_EXEC_FLAGS);
const NODE_INLINE_EXEC_FLAG_SET = new Set([
  '-e', '--eval',
  '-p', '--print',
  '--input-type',
]);
const SHELL_EXEC_NODE_FORBIDDEN_FLAG_MESSAGE = 'Command rejected: node flags that evaluate code or preload modules (-e, --eval, -p, --print, -r, --require, --import, --loader, --input-type) are not allowed, and neither is reading a script from stdin.';
const SHELL_EXEC_ENV_ASSIGNMENT_RE = /^\s*\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:'[^']*'|"[^"]*"|[^;]+)\s*;\s*/;
const SHELL_EXEC_ALLOWED_PREFIXES_MESSAGE = `Command rejected: allowed prefixes are Windows: git read-only subcommands, node, npm run, npm list, powershell -Command "${POWERSHELL_READ_CMDLETS.join('/')}", powershell -Command "$env:KEY = 'value'; <allowed-command>", where, where.exe, cat, ls, grep, rg, pwd, and echo; macOS: git read-only subcommands, node, npm run, npm list, cat, ls, grep, rg, pwd, echo, test -f, and date.`;
const SHELL_EXEC_MAC_POWERSHELL_MESSAGE = 'Command rejected: PowerShell commands are not supported by exec_shell on macOS; use cat, ls, grep, rg, pwd, test -f, date, or echo instead.';
const SEARCH_OUTPUT_MAX_LINES = 200;
const SEARCH_OUTPUT_MAX_BYTES = 200 * 1024;

function splitShellLike(command) {
  const tokens = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if ((ch === '"' || ch === "'") && !inQuote) {
      inQuote = true;
      quoteChar = ch;
      continue;
    }
    if (inQuote && ch === quoteChar) {
      inQuote = false;
      quoteChar = '';
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (inQuote) return { error: 'Unclosed quote in command.' };
  if (current) tokens.push(current);
  return { tokens };
}

function splitTopLevelPipe(script) {
  const segments = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if ((ch === '"' || ch === "'") && !inQuote) {
      inQuote = true;
      quoteChar = ch;
      current += ch;
      continue;
    }
    if (inQuote && ch === quoteChar) {
      inQuote = false;
      quoteChar = '';
      current += ch;
      continue;
    }
    if (!inQuote && ch === '|') {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuote) return { error: 'Unclosed quote in command.' };
  segments.push(current.trim());
  return { segments };
}

function hasShellOperator(command) {
  const raw = String(command || '');
  if (/[\r\n;&<>`]/.test(raw) || /&&|\|\|/.test(raw)) return true;
  return splitTopLevelPipe(raw).segments?.length > 1;
}

function isUnsafePathArgument(token) {
  const raw = String(token || '').trim().replace(/^['"]|['"]$/g, '');
  if (!raw) return false;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return true;
  return PS_PATH_TRAVERSAL_RE.test(raw.replace(/\\/g, '/'));
}

function validatePowerShellSegment(segment, { pipeTarget = false } = {}) {
  const { tokens, error } = splitShellLike(segment);
  if (error) return { ok: false, error };
  const [command, ...args] = tokens || [];
  const lower = String(command || '').toLowerCase();
  if (!lower) return { ok: false, error: 'Empty PowerShell command segment.' };
  if (PS_BLOCKED_PIPE_TARGET_SET.has(lower)) {
    return { ok: false, error: 'PowerShell pipe target is not allowed.' };
  }
  const allowed = pipeTarget ? PS_PIPE_TARGET_SET.has(lower) : PS_READ_CMDLET_SET.has(lower);
  if (!allowed) return { ok: false, error: 'PowerShell command is not in the read-only allowlist.' };
  if (args.some(isUnsafePathArgument)) {
    return { ok: false, error: 'PowerShell path arguments must not use traversal or UNC paths.' };
  }
  return { ok: true };
}

function validateReadOnlyPowerShellScript(script) {
  const trimmed = String(script || '').trim();
  if (!trimmed) return { ok: false, error: 'Empty PowerShell command.' };

  const pipeSplit = splitTopLevelPipe(trimmed);
  if (pipeSplit.error) return { ok: false, error: pipeSplit.error };
  const segments = pipeSplit.segments || [];
  if (segments.length > 2 || segments.some(segment => !segment)) {
    return { ok: false, error: 'Only a single unambiguous PowerShell pipe is allowed.' };
  }
  if (segments.length === 2) {
    const source = validatePowerShellSegment(segments[0]);
    if (!source.ok) return source;
    return validatePowerShellSegment(segments[1], { pipeTarget: true });
  }
  return validatePowerShellSegment(segments[0]);
}

function isSafeGitCwdArg(arg) {
  const raw = String(arg || '').trim().replace(/^['"]|['"]$/g, '');
  if (!raw || raw.startsWith('\\\\') || raw.startsWith('//')) return false;
  return !PS_PATH_TRAVERSAL_RE.test(raw.replace(/\\/g, '/'));
}

function hasForbiddenGitGrepArg(args) {
  return (args || []).some((raw) => {
    const arg = String(raw || '');
    const lower = arg.toLowerCase();
    return (
      lower === '--ext-grep' ||
      lower === '--open-files-in-pager' ||
      lower.startsWith('--open-files-in-pager=') ||
      arg === '-O' ||
      arg.startsWith('-O')
    );
  });
}

function hasForbiddenRipgrepArg(args) {
  return (args || []).some((raw) => {
    const lower = String(raw || '').toLowerCase();
    return (
      lower === '--pre' ||
      lower.startsWith('--pre=') ||
      lower === '--hostname-bin' ||
      lower.startsWith('--hostname-bin=')
    );
  });
}

function getGitReadOnlySubcommand(tokens) {
  if (String(tokens[0] || '').toLowerCase() !== 'git') return null;
  let index = 1;
  while (index < tokens.length) {
    const token = String(tokens[index] || '');
    if (token === '-C') {
      if (!isSafeGitCwdArg(tokens[index + 1])) return null;
      index += 2;
      continue;
    }
    break;
  }
  const subcommand = String(tokens[index] || '').toLowerCase();
  const next = String(tokens[index + 1] || '').toLowerCase();
  if (['status', 'log', 'diff', 'show', 'branch'].includes(subcommand)) return subcommand;
  if (subcommand === 'grep' && !hasForbiddenGitGrepArg(tokens.slice(index + 1))) return 'grep';
  if (subcommand === 'ls-files') return 'ls-files';
  if (subcommand === 'remote' && next === '-v') return 'remote -v';
  if (subcommand === 'stash' && ['show', 'list'].includes(next)) return `stash ${next}`;
  return null;
}

function isSearchShellCommand(command) {
  if (hasShellOperator(command)) return false;
  const { tokens, error } = splitShellLike(String(command || '').trim());
  if (error || !tokens?.length) return false;
  const lower = String(tokens[0] || '').toLowerCase();
  if (lower === 'grep' || lower === 'rg') return true;
  return lower === 'git' && getGitReadOnlySubcommand(tokens) === 'grep';
}

function capSearchOutput(text, { maxLines = SEARCH_OUTPUT_MAX_LINES, maxBytes = SEARCH_OUTPUT_MAX_BYTES } = {}) {
  const raw = String(text ?? '');
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  if (normalized.endsWith('\n')) lines.pop();
  const totalLines = lines.length;
  const lineTruncated = totalLines > maxLines;
  const visibleLineLimit = lineTruncated ? Math.max(0, maxLines - 1) : maxLines;
  let capped = lineTruncated ? lines.slice(0, visibleLineLimit).join('\n') : raw;
  const cappedBuffer = Buffer.from(capped, 'utf8');
  const byteTruncated = cappedBuffer.length > maxBytes;
  if (byteTruncated) capped = cappedBuffer.subarray(0, maxBytes).toString('utf8');
  const truncated = lineTruncated || byteTruncated;
  if (truncated) {
    capped = `${capped}${capped ? '\n' : ''}[output truncated — ${totalLines} lines total; limit ${maxLines} lines / ${maxBytes} bytes]`;
  }
  return { text: capped, truncated, totalLines, lineTruncated, byteTruncated };
}

function capSearchCommandResult(result, options = {}) {
  const stdout = capSearchOutput(result?.stdout, options);
  const stderr = capSearchOutput(result?.stderr, options);
  const capped = { ...result, stdout: stdout.text, stderr: stderr.text };
  if (stdout.truncated || stderr.truncated) {
    capped.degraded = {
      truncated: true,
      reason: 'search_output_limit',
      maxLines: options.maxLines ?? SEARCH_OUTPUT_MAX_LINES,
      maxBytes: options.maxBytes ?? SEARCH_OUTPUT_MAX_BYTES,
      stdoutOriginalLines: stdout.totalLines,
      stderrOriginalLines: stderr.totalLines,
    };
  }
  return capped;
}

function isReadOnlyShellCommand(command, platform = process.platform) {
  const trimmed = String(command || '').trim();
  const psMatch = trimmed.match(SHELL_EXEC_POWERSHELL_RE);
  if (psMatch) {
    if (platform === 'darwin') return false;
    const { script } = stripLeadingShellExecEnvAssignments(psMatch[1]);
    return validateReadOnlyPowerShellScript(script).ok;
  }
  const normalized = trimmed.replace(/\s+/g, ' ').toLowerCase();
  if (!normalized || hasShellOperator(command)) return false;
  const { tokens, error } = splitShellLike(command);
  if (error || !tokens?.length) return false;
  if (String(tokens[0] || '').toLowerCase() === 'git') {
    return Boolean(getGitReadOnlySubcommand(tokens));
  }
  if (String(tokens[0] || '').toLowerCase() === 'rg' && hasForbiddenRipgrepArg(tokens.slice(1))) {
    return false;
  }
  const allowedCommands = platform === 'darwin'
    ? [...READ_ONLY_COMMANDS, ...MAC_READ_ONLY_COMMANDS]
    : READ_ONLY_COMMANDS;
  return allowedCommands.some(prefix => normalized === prefix || normalized.startsWith(`${prefix} `));
}

function stripGitOverrideEnv(env = {}) {
  const out = { ...env };
  delete out.GIT_DIR;
  delete out.GIT_WORK_TREE;
  return out;
}

function stripLeadingShellExecEnvAssignments(script) {
  let rest = String(script || '');
  let stripped = false;
  while (SHELL_EXEC_ENV_ASSIGNMENT_RE.test(rest)) {
    rest = rest.replace(SHELL_EXEC_ENV_ASSIGNMENT_RE, '');
    stripped = true;
  }
  return { script: rest.trimStart(), stripped };
}

function hasTopLevelPipe(command) {
  const split = splitTopLevelPipe(command);
  return !split.error && (split.segments || []).length > 1;
}

function powershellExe() {
  return process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
}

function buildPowerShellEncodedCommandInvocation(script) {
  // Prompt #3158 check sentinel: EncodedCommand\|buildPowerShellEncoded
  const encodedCommand = Buffer.from(String(script || ''), 'utf16le').toString('base64');
  return {
    file: powershellExe(),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
  };
}

function buildMacShellInvocation(script) {
  return {
    file: existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash',
    args: ['-c', String(script || '')],
  };
}

function grepExecutable(platform = process.platform) {
  if (platform !== 'win32') return 'grep';
  const candidates = [
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'grep.exe'),
    process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Git', 'usr', 'bin', 'grep.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'grep.exe'),
  ].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate)) || 'grep';
}

function findNodeCodeExecFlag(args, { allowInlineNode = false } = {}) {
  for (const raw of args || []) {
    const arg = String(raw || '');
    if (arg === '-') return '-';
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    const normalizedFlag = flag.toLowerCase();
    if (NODE_CODE_EXEC_FLAG_SET.has(normalizedFlag)
        && !(allowInlineNode && NODE_INLINE_EXEC_FLAG_SET.has(normalizedFlag))) return flag;
  }
  return null;
}

function isApolloTestDirectoryArg(arg, cwd) {
  const raw = String(arg || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '').toLowerCase();
  if (normalized === 'src/apollo') return true;
  try {
    return resolve(cwd, raw).toLowerCase() === resolve(cwd, 'src', 'apollo').toLowerCase();
  } catch {
    return false;
  }
}

function buildPlainShellExec(trimmed, cwd, platform = process.platform, { allowInlineNode = false } = {}) {
  const hasBlockedOperator = platform === 'darwin' ? hasShellOperator(trimmed) : hasTopLevelPipe(trimmed);
  if (hasBlockedOperator || (platform !== 'darwin' && SHELL_EXEC_FORBIDDEN_PS_RE.test(trimmed))) {
    return { error: 'Command rejected: shell operators and destructive commands are not allowed.' };
  }

  const { tokens, error } = splitShellLike(trimmed);
  if (error) return { error };
  const [cmd, ...args] = tokens || [];
  const lower = String(cmd || '').toLowerCase();
  const lowerTrimmed = trimmed.toLowerCase();
  if ((lower === 'grep' || lower === 'rg') && hasShellOperator(trimmed)) {
    return { error: 'Command rejected: shell operators and destructive commands are not allowed.' };
  }
  if (platform === 'darwin' && SHELL_EXEC_FORBIDDEN_POSIX_COMMANDS.has(lower)) {
    return { error: 'Command rejected: shell operators and destructive commands are not allowed.' };
  }

  if (lower === 'git' && lowerTrimmed.startsWith('git ')) {
    if (!isReadOnlyShellCommand(trimmed, platform)) {
      return { error: 'Command rejected: only read-only git subcommands are allowed.' };
    }
    return { file: 'git', args, env: stripGitOverrideEnv(process.env) };
  }
  if (lower === 'node' && lowerTrimmed.startsWith('node ')) {
    if (findNodeCodeExecFlag(args, { allowInlineNode })) {
      return { error: SHELL_EXEC_NODE_FORBIDDEN_FLAG_MESSAGE };
    }
    if (args.includes('--test') && args.some(arg => isApolloTestDirectoryArg(arg, cwd))) {
      return { apolloTestArgs: args };
    }
    return { file: 'node', args };
  }
  if (lower === 'npm' && args.length > 0) {
    const subcommand = String(args[0] || '').toLowerCase();
    if (['run', 'list'].includes(subcommand)) return { file: 'npm', args };
  }
  if (platform === 'darwin') {
    if (lower === 'cat' && args.length > 0) return buildMacShellInvocation(trimmed);
    if (lower === 'ls' && (lowerTrimmed === 'ls' || args.length > 0)) return buildMacShellInvocation(trimmed);
    if (lower === 'pwd' && lowerTrimmed === 'pwd') return buildMacShellInvocation(trimmed);
    if (lower === 'echo' && lowerTrimmed.startsWith('echo ')) return buildMacShellInvocation(trimmed);
    if (lower === 'test' && String(args[0] || '').toLowerCase() === '-f' && args.length === 2) return buildMacShellInvocation(trimmed);
    if (lower === 'date' && lowerTrimmed === 'date') return buildMacShellInvocation(trimmed);
  }
  if (lower === 'grep' && args.length >= 2) return { file: grepExecutable(platform), args };
  if (lower === 'rg' && args.length >= 1 && !hasForbiddenRipgrepArg(args)) {
    return { file: cmd, args: ['--no-config', ...args] };
  }
  if (lower === 'cat' && lowerTrimmed.startsWith('cat ')) return buildPowerShellEncodedCommandInvocation(`Get-Content ${args.map(quotePowerShellLiteral).join(' ')}`);
  if (lower === 'ls' && (lowerTrimmed === 'ls' || lowerTrimmed.startsWith('ls '))) return buildPowerShellEncodedCommandInvocation(`Get-ChildItem ${args.map(quotePowerShellLiteral).join(' ')}`.trim());
  if (lower === 'pwd' && lowerTrimmed === 'pwd') return buildPowerShellEncodedCommandInvocation('Get-Location');
  if (lower === 'echo' && lowerTrimmed.startsWith('echo ')) return buildPowerShellEncodedCommandInvocation(`Write-Output ${args.map(quotePowerShellLiteral).join(' ')}`);
  if ((lower === 'where' || lower === 'where.exe') && args.length > 0) return { file: cmd, args };

  return { error: SHELL_EXEC_ALLOWED_PREFIXES_MESSAGE };
}

function buildPowerShellScriptExec(script) {
  const trimmed = String(script || '').trim();
  if (!trimmed) return { error: SHELL_EXEC_ALLOWED_PREFIXES_MESSAGE };
  const validation = validateReadOnlyPowerShellScript(trimmed);
  if (!validation.ok || SHELL_EXEC_FORBIDDEN_PS_RE.test(trimmed)) {
    return { error: 'Command rejected: only read-only PowerShell commands are allowed.' };
  }
  return buildPowerShellEncodedCommandInvocation(trimmed);
}

function validateExecCommand(command, { cwd = process.cwd(), platform = process.platform, allowInlineNode = false } = {}) {
  const trimmed = String(command || '').trim();
  if (!trimmed) return { error: '"command" is required.' };

  const psMatch = trimmed.match(SHELL_EXEC_POWERSHELL_RE);
  if (psMatch) {
    if (platform === 'darwin') {
      return { error: SHELL_EXEC_MAC_POWERSHELL_MESSAGE };
    }
    const rawScript = String(psMatch[1] || '');
    const { script: strippedScript, stripped } = stripLeadingShellExecEnvAssignments(rawScript);
    const scriptToValidate = stripped ? strippedScript : rawScript.trim();
    if (!scriptToValidate) return { error: SHELL_EXEC_ALLOWED_PREFIXES_MESSAGE };
    const validation = buildPowerShellScriptExec(scriptToValidate);
    if (validation.error) return validation;
    return buildPowerShellEncodedCommandInvocation(rawScript);
  }

  return buildPlainShellExec(trimmed, cwd, platform, { allowInlineNode });
}

export {
  NODE_CODE_EXEC_FLAGS,
  POWERSHELL_BLOCKED_PIPE_TARGETS,
  POWERSHELL_READ_CMDLETS,
  POWERSHELL_SAFE_PIPE_TARGETS,
  MAC_READ_ONLY_COMMANDS,
  READ_ONLY_COMMANDS,
  SEARCH_OUTPUT_MAX_BYTES,
  SEARCH_OUTPUT_MAX_LINES,
  SHELL_EXEC_ALLOWED_PREFIXES_MESSAGE,
  SHELL_EXEC_MAC_POWERSHELL_MESSAGE,
  SHELL_EXEC_NODE_FORBIDDEN_FLAG_MESSAGE,
  buildPowerShellEncodedCommandInvocation,
  capSearchCommandResult,
  capSearchOutput,
  isReadOnlyShellCommand,
  isSearchShellCommand,
  validateExecCommand,
  validateReadOnlyPowerShellScript,
};
