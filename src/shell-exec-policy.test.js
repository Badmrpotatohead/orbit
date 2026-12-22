import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPowerShellEncodedCommandInvocation,
  capSearchCommandResult,
  isReadOnlyShellCommand,
  isSearchShellCommand,
  SHELL_EXEC_MAC_POWERSHELL_MESSAGE,
  validateExecCommand,
} from './shell-exec-policy.js';

test('orbit_exec_shell read-only git policy permits stash inspection', () => {
  assert.equal(isReadOnlyShellCommand('git stash list'), true);
  assert.equal(isReadOnlyShellCommand('git stash show'), true);
  assert.equal(isReadOnlyShellCommand('git stash show -p'), true);
});

test('orbit_exec_shell read-only git policy permits ls-files diagnostics', () => {
  assert.equal(isReadOnlyShellCommand('git ls-files'), true);
  assert.equal(isReadOnlyShellCommand('git ls-files -u'), true);
  assert.equal(isReadOnlyShellCommand('git ls-files -m'), true);
  assert.equal(isReadOnlyShellCommand('git ls-files -s'), true);
  assert.equal(isReadOnlyShellCommand('git ls-files -o'), true);
});

test('orbit_exec_shell classifier permits git grep as a read-only git subcommand', () => {
  for (const command of [
    'git grep needle',
    'git grep -n needle -- src',
    'git -C project grep needle',
  ]) {
    assert.equal(isReadOnlyShellCommand(command), true, command);
    const spec = validateExecCommand(command, { platform: 'win32' });
    assert.equal(spec.error, undefined, command);
    assert.equal(spec.file, 'git', command);
  }
});

test('orbit_exec_shell permits grep and rg directly on Windows and macOS', () => {
  for (const platform of ['win32', 'darwin']) {
    const grep = validateExecCommand('grep -n needle src/file.js', { platform });
    assert.equal(grep.error, undefined, `${platform}: grep`);
    assert.match(grep.file, platform === 'win32' ? /grep(?:\.exe)?$/i : /^grep$/);
    assert.deepEqual(grep.args, ['-n', 'needle', 'src/file.js']);

    const rg = validateExecCommand('rg -n needle src', { platform });
    assert.equal(rg.error, undefined, `${platform}: rg`);
    assert.equal(rg.file, 'rg');
    assert.deepEqual(rg.args, ['--no-config', '-n', 'needle', 'src']);
  }
});

test('orbit_exec_shell search allowlist blocks subprocess escape flags', () => {
  for (const command of [
    'git grep --ext-grep needle',
    'git grep --open-files-in-pager=sh needle',
    'git grep -O sh needle',
    'rg --pre sh needle',
    'rg --pre=sh needle',
    'rg --hostname-bin sh needle',
  ]) {
    assert.equal(isReadOnlyShellCommand(command), false, command);
    assert.match(validateExecCommand(command, { platform: 'win32' }).error || '', /rejected|allowed/i, command);
  }
});

test('orbit_exec_shell search commands do not weaken shell-operator rejection', () => {
  for (const platform of ['win32', 'darwin']) {
    for (const command of [
      'grep needle file; rm file',
      'rg needle src && echo escaped',
      'git grep needle | cat',
      'grep needle file > output.txt',
      'rg `whoami` src',
    ]) {
      assert.match(validateExecCommand(command, { platform }).error || '', /rejected|not allowed/i, `${platform}: ${command}`);
    }
  }
});

test('orbit_exec_shell preserves existing read-only command behavior', () => {
  const commands = [
    ['git status --short', 'git'],
    ['git log --oneline -10', 'git'],
    ['git diff HEAD', 'git'],
    ['cat package.json', 'powershell.exe'],
    ['ls src', 'powershell.exe'],
    ['npm run test', 'npm'],
  ];
  for (const [command, file] of commands) {
    const spec = validateExecCommand(command, { platform: 'win32' });
    assert.equal(spec.error, undefined, command);
    assert.equal(spec.file, file, command);
  }
});

test('orbit_exec_shell search output is capped at 200 lines with degraded metadata', () => {
  const stdout = Array.from({ length: 205 }, (_, index) => `match-${index + 1}`).join('\n');
  const result = capSearchCommandResult({ stdout, stderr: '', exitCode: 0, cwd: '/repo' });

  assert.equal(result.stdout.split('\n').length, 200);
  assert.equal(result.stdout.split('\n').filter(line => line.startsWith('match-')).length, 199);
  assert.doesNotMatch(result.stdout, /match-200/);
  assert.match(result.stdout, /output truncated/);
  assert.deepEqual(result.degraded, {
    truncated: true,
    reason: 'search_output_limit',
    maxLines: 200,
    maxBytes: 204800,
    stdoutOriginalLines: 205,
    stderrOriginalLines: 0,
  });
});

test('orbit_exec_shell search output at the line limit is not marked degraded', () => {
  const stdout = Array.from({ length: 200 }, (_, index) => `match-${index + 1}`).join('\n');
  const result = capSearchCommandResult({ stdout, stderr: '', exitCode: 0 });
  assert.equal(result.stdout, stdout);
  assert.equal(result.degraded, undefined);
});

test('orbit_exec_shell identifies only allowlisted search commands for output capping', () => {
  assert.equal(isSearchShellCommand('git grep needle'), true);
  assert.equal(isSearchShellCommand('grep needle file'), true);
  assert.equal(isSearchShellCommand('rg needle src'), true);
  assert.equal(isSearchShellCommand('git status --short'), false);
  assert.equal(isSearchShellCommand('rg needle src | cat'), false);
});

test('orbit_exec_shell read-only git policy blocks destructive stash commands', () => {
  assert.equal(isReadOnlyShellCommand('git stash pop'), false);
  assert.equal(isReadOnlyShellCommand('git stash drop'), false);
  assert.equal(isReadOnlyShellCommand('git stash apply'), false);
});

test('orbit_exec_shell rejects every mutating git subcommand', () => {
  for (const command of [
    'git commit --allow-empty -m "deploy trigger"',
    'git push origin main',
    'git pull',
    'git fetch',
    'git checkout main',
    'git merge feature',
    'git rebase main',
    'git reset --hard HEAD',
    'git clean -fd',
    'git stash pop',
    'git stash drop',
  ]) {
    assert.equal(isReadOnlyShellCommand(command), false, command);
    assert.match(validateExecCommand(command, { platform: 'win32' }).error || '', /only read-only git subcommands/i, command);
  }
});

test('orbit_exec_shell rejects node flags that evaluate arbitrary code', () => {
  // Regression: `node` was previously allowed with unrestricted args, so
  // `node -e "<js>"` was a full RCE bypass of every other rule in the policy.
  const win = { cwd: 'C:/Sivants Projects/Orbit', platform: 'win32' };
  const payloads = [
    'node -e "require(\'child_process\').execSync(\'schtasks /Create /TN x /TR calc /SC MINUTE\')"',
    'node --eval "require(\'fs\').writeFileSync(\'evil.ps1\',\'x\')"',
    'node -p "require(\'os\').homedir()"',
    'node --print "1"',
    'node -r ./preload.js script.mjs',
    'node --require ./preload.js script.mjs',
    'node --import ./preload.mjs script.mjs',
    'node --loader ./loader.mjs script.mjs',
    'node --experimental-loader ./loader.mjs script.mjs',
    'node --input-type=module -e "import(\'fs\')"',
    'node --eval=console.log(1)',
    'node -',
  ];
  for (const payload of payloads) {
    const result = validateExecCommand(payload, win);
    assert.ok(result.error, `expected rejection for: ${payload}`);
    assert.equal(result.file, undefined, `must not build an invocation for: ${payload}`);
  }
});

test('orbit_exec_shell permits inline node evaluation only when explicitly enabled', () => {
  const win = { cwd: 'C:/Sivants Projects/Orbit', platform: 'win32', allowInlineNode: true };
  for (const command of [
    'node -e "console.log(1)"',
    'node --eval=console.log(1)',
    'node -p "1 + 1"',
    'node --print "1 + 1"',
    'node --input-type=module -e "console.log(1)"',
  ]) {
    const result = validateExecCommand(command, win);
    assert.equal(result.error, undefined, `expected inline node invocation: ${command}`);
    assert.equal(result.file, 'node');
  }

  for (const command of [
    'node -r ./preload.js script.mjs',
    'node --require ./preload.js script.mjs',
    'node --import ./preload.mjs script.mjs',
    'node --loader ./loader.mjs script.mjs',
    'node --experimental-loader ./loader.mjs script.mjs',
    'node -',
  ]) {
    const result = validateExecCommand(command, win);
    assert.ok(result.error, `expected rejection for: ${command}`);
    assert.equal(result.file, undefined, `must not build an invocation for: ${command}`);
  }
});

test('orbit_exec_shell still permits legitimate node script and test invocations', () => {
  const win = { cwd: 'C:/Sivants Projects/Orbit', platform: 'win32' };
  const script = validateExecCommand('node scripts/reconcile-completions.mjs --project imagestudio', win);
  assert.equal(script.error, undefined);
  assert.equal(script.file, 'node');

  const apollo = validateExecCommand('node --test src/apollo', win);
  assert.equal(apollo.error, undefined);
  assert.deepEqual(apollo.apolloTestArgs, ['--test', 'src/apollo']);
});

test('PowerShell encoded command helper round-trips parser-sensitive payload byte-exact', () => {
  const script = 'Write-Output \'payload: `backtick ------- $(x) "quote"\'';
  const spec = buildPowerShellEncodedCommandInvocation(script);
  const encodedIndex = spec.args.indexOf('-EncodedCommand');
  assert.notEqual(encodedIndex, -1);
  assert.equal(spec.args.includes('-Command'), false);
  const decoded = Buffer.from(spec.args[encodedIndex + 1], 'base64').toString('utf16le');
  assert.equal(decoded, script);
});

test('orbit_exec_shell PowerShell validation returns encoded transport only', () => {
  const spec = validateExecCommand('powershell -Command "Get-Content package.json"');
  assert.equal(spec.error, undefined);
  assert.equal(spec.args.includes('-EncodedCommand'), true);
  assert.equal(spec.args.includes('-Command'), false);
});

test('orbit_exec_shell aliases return encoded PowerShell transport only', () => {
  for (const command of ['cat package.json', 'ls src', 'pwd', 'echo "`backtick ------- $(x) ""quote"""']) {
    const spec = validateExecCommand(command, { platform: 'win32' });
    assert.equal(spec.error, undefined);
    assert.equal(spec.args.includes('-EncodedCommand'), true);
    assert.equal(spec.args.includes('-Command'), false);
  }
});

test('orbit_exec_shell macOS commands use zsh/bash shell transport', () => {
  for (const command of ['cat package.json', 'ls src', 'pwd', 'echo hello', 'test -f package.json', 'date']) {
    const spec = validateExecCommand(command, { platform: 'darwin' });
    assert.equal(spec.error, undefined, command);
    assert.ok(['/bin/zsh', '/bin/bash'].includes(spec.file), command);
    assert.deepEqual(spec.args, ['-c', command]);
  }
});

test('orbit_exec_shell macOS keeps shared git/node/npm allowlist', () => {
  for (const command of ['node scripts/build.mjs', 'git log --oneline', 'npm run lint', 'npm list']) {
    const spec = validateExecCommand(command, { platform: 'darwin' });
    assert.equal(spec.error, undefined, command);
  }
});

test('orbit_exec_shell rejects node code-eval flags on macOS too', () => {
  const spec = validateExecCommand('node -e "console.log(1)"', { platform: 'darwin' });
  assert.ok(spec.error, 'node -e must be rejected on darwin');
});

test('orbit_exec_shell macOS rejects destructive and PowerShell commands clearly', () => {
  for (const command of ['rm file.txt', 'mv a b', 'chmod 777 file.txt', 'sudo ls', 'curl https://example.com', 'wget https://example.com', 'echo a > file.txt']) {
    const spec = validateExecCommand(command, { platform: 'darwin' });
    assert.match(spec.error || '', /rejected|not allowed/i, command);
  }

  const psSpec = validateExecCommand('powershell -Command "Get-Content package.json"', { platform: 'darwin' });
  assert.equal(psSpec.error, SHELL_EXEC_MAC_POWERSHELL_MESSAGE);
  assert.match(psSpec.error, /use cat/i);
});

test('orbit_exec_shell read-only command helper is platform-aware', () => {
  assert.equal(isReadOnlyShellCommand('grep version package.json', 'darwin'), true);
  assert.equal(isReadOnlyShellCommand('grep version package.json', 'win32'), true);
  assert.equal(isReadOnlyShellCommand('rg version package.json', 'darwin'), true);
  assert.equal(isReadOnlyShellCommand('rg version package.json', 'win32'), true);
  assert.equal(isReadOnlyShellCommand('test -f package.json', 'darwin'), true);
  assert.equal(isReadOnlyShellCommand('date', 'darwin'), true);
});
