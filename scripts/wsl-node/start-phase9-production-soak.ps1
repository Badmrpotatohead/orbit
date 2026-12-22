[CmdletBinding()]
param(
  [ValidateSet('Short', 'Full', 'Agent')]
  [string]$Mode = 'Full'
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$controllerScript = Join-Path $repoRoot 'scripts\wsl-node\phase9-production-soak.mjs'
$stateRoot = Join-Path $repoRoot '.orbit\tmp\phase9-controller'
$stdoutPath = Join-Path $stateRoot 'controller.stdout'
$stderrPath = Join-Path $stateRoot 'controller.stderr'
$statePath = Join-Path $stateRoot 'controller-state.json'
$evidenceRoot = if ($Mode -eq 'Short') {
  Join-Path $repoRoot '.orbit\tmp\phase9-smoke'
} else {
  Join-Path $repoRoot '.orbit\tmp\phase9-live'
}

New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
New-Item -ItemType Directory -Path $evidenceRoot -Force | Out-Null
Remove-Item -LiteralPath $stdoutPath, $stderrPath, $statePath -Force -ErrorAction SilentlyContinue

wsl.exe --distribution Ubuntu-22.04 --user root --exec /bin/cp `
  '/mnt/c/Sivants Projects/Orbit/scripts/wsl-node/phase9-production-soak.mjs' `
  /var/tmp/phase9-production-soak.mjs
if ($LASTEXITCODE -ne 0) { throw 'Failed to copy the Phase 9 harness into Ubuntu-22.04.' }
wsl.exe --distribution Ubuntu-22.04 --user root --exec /bin/chmod `
  755 /var/tmp/phase9-production-soak.mjs
if ($LASTEXITCODE -ne 0) { throw 'Failed to make the Phase 9 harness executable.' }

$relayBytes = New-Object byte[] 48
[Security.Cryptography.RandomNumberGenerator]::Fill($relayBytes)
$relayKey = [Convert]::ToBase64String($relayBytes)
$relayUrl = 'ws://172.25.16.1:4872'
$nodeId = (& wsl.exe --distribution Ubuntu-22.04 --user orbit-node --exec `
  /bin/cat /var/lib/orbit-node/.orbit/node_id).Trim()
if ($nodeId -notmatch '^[0-9a-fA-F-]{36}$') {
  throw 'Ubuntu-22.04 did not provide a valid Orbit node identity.'
}
$priorWslenv = $env:WSLENV
$env:PHASE9_RELAY_KEY = $relayKey
$env:PHASE9_RELAY_URL = $relayUrl
$env:PHASE9_PREPARE_EPHEMERAL = if ($Mode -eq 'Agent') { '0' } else { '1' }
$env:WSLENV = if ($priorWslenv) {
  "${priorWslenv}:PHASE9_RELAY_KEY:PHASE9_RELAY_URL:PHASE9_PREPARE_EPHEMERAL"
} else {
  'PHASE9_RELAY_KEY:PHASE9_RELAY_URL:PHASE9_PREPARE_EPHEMERAL'
}

try {
  wsl.exe --distribution Ubuntu-22.04 --user root --exec `
    /usr/sbin/runuser --preserve-environment -u orbit-node -- `
    env HOME=/var/lib/orbit-node `
    ORBIT_NODE_MODE=wsl-node `
    ORBIT_CONFIG_DIR=/var/lib/orbit-node/.orbit `
    ORBIT_NODE_ID=$nodeId `
    ORBIT_BOOT_HAS_WINDOW=0 `
    ORBIT_IS_PACKAGED=1 `
    ELECTRON_RUN_AS_NODE=1 `
    PATH=/usr/local/bin:/usr/bin:/bin `
    /opt/orbit-node/current/runtime/electron/electron `
    /var/tmp/phase9-production-soak.mjs configure-relay
  if ($LASTEXITCODE -ne 0) { throw 'Failed to configure the authenticated Phase 9 relay.' }
} finally {
  Remove-Item Env:PHASE9_RELAY_KEY, Env:PHASE9_RELAY_URL, Env:PHASE9_PREPARE_EPHEMERAL -ErrorAction SilentlyContinue
  $env:WSLENV = $priorWslenv
}

$controllerEnvironment = @{
  PHASE9_RELAY_KEY = $relayKey
  PHASE9_RELAY_URL = $relayUrl
  PHASE9_EVIDENCE_ROOT = $evidenceRoot
}
if ($Mode -eq 'Short') {
  $controllerEnvironment.PHASE9_ALLOW_SHORT_SOAK = '1'
  $controllerEnvironment.PHASE9_SKIP_SHORT_RESTARTS = '1'
  $controllerEnvironment.PHASE9_SOAK_DURATION_MS = '40000'
  $controllerEnvironment.PHASE9_SOAK_INTERVAL_MS = '2500'
}
$controllerMode = if ($Mode -eq 'Agent') { 'controller-agent' } else { 'controller-soak' }

$controller = Start-Process `
  -FilePath (Get-Command node).Source `
  -ArgumentList 'scripts/wsl-node/phase9-production-soak.mjs', $controllerMode `
  -WorkingDirectory $repoRoot `
  -WindowStyle Hidden `
  -Environment $controllerEnvironment `
  -RedirectStandardOutput $stdoutPath `
  -RedirectStandardError $stderrPath `
  -PassThru

$relayListening = $false
for ($attempt = 0; $attempt -lt 120; $attempt += 1) {
  if ($controller.HasExited) { break }
  $client = [Net.Sockets.TcpClient]::new()
  try {
    $pending = $client.ConnectAsync('127.0.0.1', 4872)
    if ($pending.Wait(500) -and $client.Connected) {
      $relayListening = $true
      break
    }
  } catch {
    # The bounded retry loop handles startup races.
  } finally {
    $client.Dispose()
  }
  [Threading.Thread]::Sleep(250)
}
if (-not $relayListening) {
  if (-not $controller.HasExited) { $controller.Kill() }
  throw 'The authenticated Phase 9 controller relay did not become ready.'
}

wsl.exe --distribution Ubuntu-22.04 --user root --exec `
  /bin/systemctl restart orbit-node.service
if ($LASTEXITCODE -ne 0) {
  if (-not $controller.HasExited) { $controller.Kill() }
  throw 'Failed to restart the Ubuntu-22.04 Orbit service for the soak.'
}

@{
  schemaVersion = 1
  prompt = 5864
  mode = $Mode
  processId = $controller.Id
  stdout = $stdoutPath
  stderr = $stderrPath
  evidenceRoot = $evidenceRoot
  relayPort = 4872
  distribution = 'Ubuntu-22.04'
} | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding utf8

if ($Mode -eq 'Short') {
  if (-not $controller.WaitForExit(90000)) {
    $controller.Kill()
    throw 'The short Phase 9 soak proof did not finish.'
  }
  Get-Content -LiteralPath $stdoutPath -ErrorAction SilentlyContinue
  Get-Content -LiteralPath $stderrPath -ErrorAction SilentlyContinue
  if ($controller.ExitCode -ne 0) {
    throw "The short Phase 9 soak proof failed with exit code $($controller.ExitCode)."
  }
} else {
  Get-Content -LiteralPath $statePath
}
