import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { normalizeShellLiteralInput, quotePowerShellLiteral } from '../src/utils/shell.js';

function runPwsh(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

// `runPwsh`/`parsePowerShellInput` shell out to a real `pwsh` executable so the
// PowerShell language parser itself validates the quoting (see
// publication-windows-powershell-6639.test.mjs for the same PATH-probe pattern
// used with `skip:`). Windows CI/dev machines always have pwsh, but a bare
// macOS box may not have any PowerShell installed at all. Detect it once so
// only the parser-verification assertions skip there; the pure string-literal
// assertions above them still run and pass on every platform.
function detectPwsh() {
  try {
    const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return probe.error == null && probe.status === 0;
  } catch {
    return false;
  }
}

const PWSH_AVAILABLE = detectPwsh();
const PWSH_SKIP_REASON = 'no pwsh executable on PATH to parse PowerShell literal output';

function parsePowerShellInput(source) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-shell-exec-test-'));
  const sourcePath = join(dir, 'source.ps1');
  writeFileSync(sourcePath, source, 'utf8');
  const script = [
    '$tokens = $null',
    '$errors = $null',
    `$source = Get-Content -Raw -LiteralPath ${quotePowerShellLiteral(sourcePath)}`,
    '[System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors) | Out-Null',
    'if ($errors.Count) { $errors | ConvertTo-Json -Compress; exit 1 }',
    '$tokens | Where-Object { $_.Kind -ne "EndOfInput" } | Select-Object Kind,Text | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const result = runPwsh(script);
    assert.equal(
      result.status,
      0,
      `PowerShell parser rejected input.\nstdout: ${result.stdout}\nstderr: ${result.stderr}\nerror: ${result.error?.message || ''}`,
    );
    const text = String(result.stdout || '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('PowerShell literal quoting normalizes smart single quotes before parser input', () => {
  const input = 'they\u2018re they\u2019re low\u201Aquote high\u201Bquote';
  const quoted = quotePowerShellLiteral(input);

  assert.equal(quoted.includes('\u2018'), false);
  assert.equal(quoted.includes('\u2019'), false);
  assert.equal(quoted.includes('\u201A'), false);
  assert.equal(quoted.includes('\u201B'), false);
  assert.equal(quoted, "'they''re they''re low''quote high''quote'");
});

test(
  'PowerShell literal quoting normalizes smart single quotes before parser input (pwsh parser verification)',
  { skip: !PWSH_AVAILABLE && PWSH_SKIP_REASON },
  () => {
    const input = 'they\u2018re they\u2019re low\u201Aquote high\u201Bquote';
    const quoted = quotePowerShellLiteral(input);
    const tokens = parsePowerShellInput(`Write-Output ${quoted}`);
    assert.equal(tokens.some(token => token.Text.includes('\u2019')), false);
  },
);

test('PowerShell literal quoting normalizes smart double quotes before parser input', () => {
  const input = 'say \u201Chello\u201D and low\u201Edouble high\u201Fdouble';
  const quoted = quotePowerShellLiteral(input);

  assert.equal(quoted.includes('\u201C'), false);
  assert.equal(quoted.includes('\u201D'), false);
  assert.equal(quoted.includes('\u201E'), false);
  assert.equal(quoted.includes('\u201F'), false);
  assert.equal(quoted, "'say \"hello\" and low\"double high\"double'");
});

test(
  'PowerShell literal quoting normalizes smart double quotes before parser input (pwsh parser verification)',
  { skip: !PWSH_AVAILABLE && PWSH_SKIP_REASON },
  () => {
    const input = 'say \u201Chello\u201D and low\u201Edouble high\u201Fdouble';
    const quoted = quotePowerShellLiteral(input);
    const tokens = parsePowerShellInput(`Write-Output ${quoted}`);
    assert.equal(tokens.some(token => token.Text.includes('\u201C')), false);
  },
);

test('PowerShell literal quoting preserves and escapes straight single quotes', () => {
  const quoted = quotePowerShellLiteral("they're already straight");

  assert.equal(quoted, "'they''re already straight'");
});

test(
  'PowerShell literal quoting preserves and escapes straight single quotes (pwsh parser verification)',
  { skip: !PWSH_AVAILABLE && PWSH_SKIP_REASON },
  () => {
    const quoted = quotePowerShellLiteral("they're already straight");
    parsePowerShellInput(`Write-Output ${quoted}`);
  },
);

test('PowerShell literal quoting keeps injection-style strings inside one literal token', () => {
  const quoted = quotePowerShellLiteral("'; rm -rf /; '");

  assert.equal(quoted, "'''; rm -rf /; '''");
});

test(
  'PowerShell literal quoting keeps injection-style strings inside one literal token (pwsh parser verification)',
  { skip: !PWSH_AVAILABLE && PWSH_SKIP_REASON },
  () => {
    const quoted = quotePowerShellLiteral("'; rm -rf /; '");
    const tokens = parsePowerShellInput(`Write-Output ${quoted}`);
    assert.equal(tokens.some(token => String(token.Text).toLowerCase() === 'rm'), false);
    assert.equal(tokens.some(token => token.Kind === 'Semi'), false);
  },
);

test('PowerShell literal quoting handles large inputs without parser errors', () => {
  const input = `${'abc\u2019def '.repeat(10000)}tail`;
  const quoted = quotePowerShellLiteral(input);

  assert.equal(quoted.includes('\u2019'), false);
  assert.ok(quoted.length > input.length);
});

test(
  'PowerShell literal quoting handles large inputs without parser errors (pwsh parser verification)',
  { skip: !PWSH_AVAILABLE && PWSH_SKIP_REASON },
  () => {
    const input = `${'abc\u2019def '.repeat(10000)}tail`;
    const quoted = quotePowerShellLiteral(input);
    parsePowerShellInput(`Write-Output ${quoted}`);
  },
);

test('shell literal normalization is scoped to PowerShell contexts', () => {
  const input = 'cmd keeps \u2019 and \u201C and \u201D and \u2014 intact';

  assert.equal(normalizeShellLiteralInput(input, { shell: 'cmd.exe' }), input);
  assert.equal(normalizeShellLiteralInput(input, { shell: 'bash' }), input);
  assert.equal(normalizeShellLiteralInput(input, { shell: 'pwsh' }), "cmd keeps ' and \" and \" and \u2014 intact");
});
