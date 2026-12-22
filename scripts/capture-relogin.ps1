# capture-relogin.ps1 -- run the MOMENT the interactive `claude` CLI bounces to /login,
# BEFORE you re-login (login rewrites the creds file and destroys the evidence).
# Have CLAUDE DESKTOP run this (the CLI session is dead at that point).
# Read-only. Writes a timestamped snapshot to ~/.orbit/relogin-captures.

$ErrorActionPreference = 'Continue'
$outDir = Join-Path $env:USERPROFILE '.orbit\relogin-captures'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $outDir "capture-$stamp.txt"
$lines = @()
$lines += "=== RE-LOGIN CAPTURE $stamp ==="
$lines += "now: $(Get-Date -Format 'o')"

# 1) How many interactive claude.exe are alive (prime suspect: concurrent sessions)
$procs = Get-Process claude -ErrorAction SilentlyContinue
$lines += ""
$lines += "--- claude.exe processes: $(($procs | Measure-Object).Count) ---"
foreach ($p in ($procs | Sort-Object StartTime)) {
  $lines += ("  PID {0,-6} start {1} CPU {2}" -f $p.Id, $p.StartTime, [math]::Round($p.CPU,1))
}

# 2) Interactive creds file: fingerprints + expiry
$cred = Join-Path $env:USERPROFILE '.claude\.credentials.json'
$lines += ""
$lines += "--- interactive ~/.claude/.credentials.json ---"
if (Test-Path -LiteralPath $cred) {
  $fi = Get-Item -LiteralPath $cred
  $lines += "  lastWrite: $($fi.LastWriteTime.ToString('o'))  size: $($fi.Length)"
  try {
    $o = (Get-Content -LiteralPath $cred -Raw | ConvertFrom-Json).claudeAiOauth
    $exp = [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$o.expiresAt).LocalDateTime
    $lines += "  accessToken[0..16]:  $($o.accessToken.Substring(0,16))"
    $lines += "  refreshToken[0..16]: $($o.refreshToken.Substring(0,16))"
    $lines += "  expiresAt: $exp   now: $(Get-Date)   EXPIRED: $($exp -lt (Get-Date))"
    $lines += "  scopes: $($o.scopes -join ',')"
  } catch { $lines += "  parse error: $_" }
} else { $lines += "  ABSENT" }

# 3) Spawn creds (confirms headless isolation still holds)
$iso = Join-Path $env:USERPROFILE '.orbit\claude-spawn-config\.credentials.json'
$lines += ""
$lines += "--- spawn ~/.orbit/claude-spawn-config/.credentials.json ---"
if (Test-Path -LiteralPath $iso) {
  $fi2 = Get-Item -LiteralPath $iso
  $lines += "  lastWrite: $($fi2.LastWriteTime.ToString('o'))  size: $($fi2.Length)"
  try {
    $o2 = (Get-Content -LiteralPath $iso -Raw | ConvertFrom-Json).claudeAiOauth
    $lines += "  accessToken[0..16]: $($o2.accessToken.Substring(0,16))  (compare prefix to interactive)"
  } catch { $lines += "  parse error: $_" }
} else { $lines += "  ABSENT (headless using env-var setup-token - good)" }

# 4) Env var + Orbit presence
$lines += ""
$lines += "--- env ---"
$envTok = [Environment]::GetEnvironmentVariable('CLAUDE_CODE_OAUTH_TOKEN','User')
$lines += ("  User CLAUDE_CODE_OAUTH_TOKEN: " + $(if ($envTok) { 'SET' } else { 'NOT set' }))
$lines += "  electron procs: $((Get-Process electron -ErrorAction SilentlyContinue | Measure-Object).Count)"

$lines | Set-Content -LiteralPath $out -Encoding UTF8
$lines | ForEach-Object { Write-Output $_ }
Write-Output ""
Write-Output "Saved: $out"
