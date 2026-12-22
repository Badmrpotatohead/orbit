param(
  [ValidateSet('Preflight', 'VerifyArtifact', 'Run', 'Cleanup', 'SelfTest')]
  [string]$Mode = 'Preflight',
  [string]$ArtifactDir = '',
  [string]$SandboxRoot = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$expectedSourceCommit = 'acde25b682db2a0d4c00049a83e2281c783d3119'
$expectedIdentitySha256 = '6e1bd91d5caa46597a20d7cbccb0237adac7d6fef9c86325c6d7feadfeb93603'

# This runner is deliberately separate from the packaged app. Only Run may start it.
$isolatedPorts = @(5953, 59999) + @(19333..19343)
$productionAndFixedPorts = @(3030, 4853, 4854, 4855, 4856, 7357)
$guardedPorts = @($productionAndFixedPorts + $isolatedPorts | Select-Object -Unique)

function Assert-SafeHostState {
  param($Processes, $ListeningPorts, [bool]$ConfigLockPresent, [bool]$DefaultRoutePresent)
  if ($null -eq $Processes -or $null -eq $ListeningPorts) {
    throw 'REFUSED: host process or TCP listener inventory is unavailable.'
  }
  if ($ConfigLockPresent) { throw 'REFUSED: production config write lock is present.' }
  if ($DefaultRoutePresent) { throw 'REFUSED: external default route is active; disconnect external networking first.' }
  foreach ($p in $Processes) {
    if ($null -eq $p -or -not $p.Name) { throw 'REFUSED: ambiguous process inventory entry.' }
    $name = [string]$p.Name
    $line = [string]$p.CommandLine
    if ($name -match '(?i)orbit.*\.exe$') { throw "REFUSED: live Orbit process $($p.ProcessId)." }
    if ($name -match '(?i)^(electron|node|nodew|pm2)(\.exe)?$') {
      if (-not $line) { throw "REFUSED: command line unavailable for possible Orbit process $($p.ProcessId)." }
      if ($line -match '(?i)(app\.asar|src[\\/](server|index)\.(js|cjs|mjs)|electron[\\/]main\.(js|cjs|mjs)|Orbit by Sivants)') {
        throw "REFUSED: possible live Orbit process $($p.ProcessId)."
      }
    }
  }
  foreach ($port in $ListeningPorts) {
    if ($guardedPorts -contains [int]$port) { throw "REFUSED: guarded TCP port $port is listening." }
  }
  return 'PASS: no Orbit process, production lock, or guarded listener detected.'
}

function Get-OperatorHome {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $profile = @(Get-CimInstance Win32_UserProfile -Filter "SID = '$sid'" -ErrorAction Stop)
  if ($profile.Count -ne 1 -or -not $profile[0].LocalPath) {
    throw 'REFUSED: operator profile path is ambiguous.'
  }
  return [IO.Path]::GetFullPath([string]$profile[0].LocalPath)
}

function Get-GeneratedBase {
  $expected = [IO.Path]::GetFullPath((Join-Path (Get-OperatorHome) 'AppData\Local\Temp')).TrimEnd('\')
  $actual = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
  if (-not [string]::Equals($actual, $expected, [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $actual -PathType Container) -or
      ((Get-Item -LiteralPath $actual -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'REFUSED: disposable TEMP root is ambiguous or redirected.'
  }
  return $actual
}

function Invoke-HostPreflight {
  $homePath = Get-OperatorHome
  # Existence is the sole inspection of the production config directory.
  $lockPresent = Test-Path -LiteralPath (Join-Path $homePath '.orbit\config.json.lock')
  $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop |
    Select-Object ProcessId, Name, CommandLine)
  if ($processes.Count -eq 0) { throw 'REFUSED: empty process inventory.' }
  $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop |
    Select-Object -ExpandProperty LocalPort)
  if ($listeners.Count -eq 0) { throw 'REFUSED: empty TCP listener inventory.' }
  $defaultRoutes = @(Get-NetRoute -ErrorAction Stop |
    Where-Object { $_.DestinationPrefix -in @('0.0.0.0/0', '::/0') })
  Assert-SafeHostState $processes $listeners $lockPresent ($defaultRoutes.Count -gt 0)
}

function Assert-Artifact {
  param([string]$Directory)
  if (-not $Directory) { throw 'REFUSED: ArtifactDir is required for Run.' }
  $directoryPath = [IO.Path]::GetFullPath($Directory)
  $exe = Join-Path $directoryPath 'Orbit by Sivants.exe'
  $asar = Join-Path $directoryPath 'resources\app.asar'
  $identityPath = Join-Path $directoryPath 'settings-recert-7908-identity.json'
  foreach ($path in @($exe, $asar, $identityPath)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "REFUSED: artifact file missing: $path" }
  }
  if ((Get-FileHash -LiteralPath $identityPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedIdentitySha256) {
    throw 'REFUSED: package inventory differs from the audited identity.'
  }
  $identity = Get-Content -LiteralPath $identityPath -Raw | ConvertFrom-Json
  if ($identity.prompt -ne '#7908' -or $identity.sourceCommit -ne $expectedSourceCommit) {
    throw 'REFUSED: artifact identity is incomplete.'
  }
  if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $identity.exeSha256 -or
      (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash.ToLowerInvariant() -ne $identity.asarSha256) {
    throw 'REFUSED: artifact hashes differ from the recorded package identity.'
  }
  $files = @($identity.files)
  if ($files.Count -ne 15899) { throw 'REFUSED: artifact file count differs from its identity.' }
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($file in $files) {
    $relative = [string]$file.path
    if (-not $relative -or $relative -match '(^|/)\.\.(/|$)|^[A-Za-z]:|^[/\\]|\\' -or -not $seen.Add($relative)) {
      throw 'REFUSED: artifact inventory contains an unsafe or duplicate path.'
    }
    $full = Join-Path $directoryPath $relative
    if (-not (Test-Path -LiteralPath $full -PathType Leaf) -or
        (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) {
      throw "REFUSED: artifact file differs: $relative"
    }
  }
  $actualFiles = @(Get-ChildItem -LiteralPath $directoryPath -Recurse -File -Force -ErrorAction Stop |
    Where-Object { $_.FullName -ne $identityPath })
  if ($actualFiles.Count -ne $files.Count) { throw 'REFUSED: artifact has extra or missing files.' }
  if (@(Get-ChildItem -LiteralPath $directoryPath -Recurse -Force -Attributes ReparsePoint -ErrorAction Stop).Count) {
    throw 'REFUSED: artifact contains reparse points.'
  }
  return @{ Directory = $directoryPath; Exe = $exe; Identity = $identity }
}

function Write-JsonUtf8 {
  param([string]$Path, $Value)
  $json = $Value | ConvertTo-Json -Depth 12
  [IO.File]::WriteAllText($Path, $json, [Text.UTF8Encoding]::new($false))
}

function Assert-GeneratedRoot {
  param([string]$Root)
  if (-not $Root) { throw 'REFUSED: SandboxRoot is required for Cleanup.' }
  $tempPath = Get-GeneratedBase
  $resolved = [IO.Path]::GetFullPath($Root).TrimEnd('\')
  $relative = $resolved.Substring([Math]::Min($resolved.Length, $tempPath.Length)).TrimStart('\')
  if (-not $resolved.StartsWith($tempPath + '\', [StringComparison]::OrdinalIgnoreCase) -or
      $relative -notmatch '^orbit-settings-recert-7908-[0-9a-f]{32}$') {
    throw 'REFUSED: cleanup target is outside a generated recertification root.'
  }
  if (-not (Test-Path -LiteralPath $resolved -PathType Container)) { throw 'REFUSED: root does not exist.' }
  $markerPath = Join-Path $resolved 'settings-recert-7908-root.json'
  if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw 'REFUSED: generated-root marker is missing.' }
  $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
  if ($marker.prompt -ne '#7908' -or $marker.root -ne $resolved) {
    throw 'REFUSED: generated-root marker does not match the target.'
  }
  if ((Get-Item -LiteralPath $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'REFUSED: generated root is a reparse point.'
  }
  $links = @(Get-ChildItem -LiteralPath $resolved -Recurse -Force -Attributes ReparsePoint -ErrorAction Stop)
  if ($links.Count) { throw 'REFUSED: root contains reparse points; inspect them before cleanup.' }
  return $resolved
}

function Invoke-SelfTest {
  $safeProcess = @([pscustomobject]@{ ProcessId = 1; Name = 'explorer.exe'; CommandLine = '' })
  $cases = @(
    @{ Name = 'live Orbit'; Processes = @([pscustomobject]@{ ProcessId = 2; Name = 'Orbit by Sivants.exe'; CommandLine = '' }); Ports = @(); Lock = $false; Network = $false },
    @{ Name = 'sidecar'; Processes = @([pscustomobject]@{ ProcessId = 3; Name = 'node.exe'; CommandLine = 'node C:\Orbit\src\server.js' }); Ports = @(); Lock = $false; Network = $false },
    @{ Name = 'ambiguous process'; Processes = @([pscustomobject]@{ ProcessId = 4; Name = 'node.exe'; CommandLine = $null }); Ports = @(); Lock = $false; Network = $false },
    @{ Name = 'production port'; Processes = $safeProcess; Ports = @(4853); Lock = $false; Network = $false },
    @{ Name = 'fixed sidecar port'; Processes = $safeProcess; Ports = @(4854); Lock = $false; Network = $false },
    @{ Name = 'config lock'; Processes = $safeProcess; Ports = @(); Lock = $true; Network = $false },
    @{ Name = 'external route'; Processes = $safeProcess; Ports = @(); Lock = $false; Network = $true },
    @{ Name = 'missing inventory'; Processes = $null; Ports = @(); Lock = $false; Network = $false }
  )
  foreach ($case in $cases) {
    $refused = $false
    try { [void](Assert-SafeHostState $case.Processes $case.Ports $case.Lock $case.Network) } catch { $refused = $_.Exception.Message -like 'REFUSED:*' }
    if (-not $refused) { throw "SelfTest failed: $($case.Name) was admitted." }
  }
  foreach ($port in $guardedPorts) {
    $refused = $false
    try { [void](Assert-SafeHostState $safeProcess @([int]$port) $false $false) } catch { $refused = $_.Exception.Message -like 'REFUSED:*' }
    if (-not $refused) { throw "SelfTest failed: guarded port $port was admitted." }
  }
  if ((Assert-SafeHostState $safeProcess @() $false) -notlike 'PASS:*') { throw 'SelfTest failed: safe fixture.' }
  foreach ($badRoot in @('C:\', (Join-Path ([IO.Path]::GetTempPath()) 'not-generated'))) {
    $refused = $false
    try { [void](Assert-GeneratedRoot $badRoot) } catch { $refused = $_.Exception.Message -like 'REFUSED:*' }
    if (-not $refused) { throw 'SelfTest failed: cleanup escaped its generated root.' }
  }
  $fixture = Join-Path (Get-GeneratedBase) ('orbit-settings-recert-7908-' + [guid]::NewGuid().ToString('N'))
  [void](New-Item -ItemType Directory -Path $fixture -ErrorAction Stop)
  try {
    Write-JsonUtf8 (Join-Path $fixture 'settings-recert-7908-root.json') @{ prompt = '#7908'; root = $fixture }
    if ((Assert-GeneratedRoot $fixture) -ne $fixture) { throw 'SelfTest failed: generated root was not admitted.' }
  } finally {
    if ((Assert-GeneratedRoot $fixture) -eq $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
  }
  'PASS: live-process, port, lock, route, ambiguity, and cleanup-boundary fixtures.'
}

switch ($Mode) {
  'SelfTest' { Invoke-SelfTest; break }
  'VerifyArtifact' {
    $artifact = Assert-Artifact $ArtifactDir
    "PASS: package inventory and source identity $($artifact.Identity.sourceCommit) verified."
    break
  }
  'Preflight' { Invoke-HostPreflight; break }
  'Cleanup' {
    $root = Assert-GeneratedRoot $SandboxRoot
    [void](Invoke-HostPreflight)
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop
    "PASS: removed generated root $root"
    break
  }
  'Run' {
    [void](Invoke-HostPreflight)
    $artifact = Assert-Artifact $ArtifactDir
    [void](Invoke-HostPreflight)
    $root = Join-Path (Get-GeneratedBase) ('orbit-settings-recert-7908-' + [guid]::NewGuid().ToString('N'))
    $root = [IO.Path]::GetFullPath($root).TrimEnd('\')
    [void](New-Item -ItemType Directory -Path $root -ErrorAction Stop)
    $dirs = @('config', 'electron-user-data', 'home', 'appdata', 'localappdata', 'projects', 'tmp')
    foreach ($dir in $dirs) { [void](New-Item -ItemType Directory -Path (Join-Path $root $dir) -ErrorAction Stop) }
    $config = @{
      port = 5953
      projectsRoot = (Join-Path $root 'projects')
      global_context_dir = (Join-Path $root 'config\global')
      projects = @{}
      updates = @{ autoUpdate = $false }
      memtrace = @{ enabled = $false }
      settings = @{ memtraceAutoRestart = $false }
      devtools = @{ remoteDebugging = $true; remoteDebuggingPort = 19333 }
    }
    Write-JsonUtf8 (Join-Path $root 'config\config.json') $config
    Write-JsonUtf8 (Join-Path $root 'settings-recert-7908-root.json') @{
      prompt = '#7908'; root = $root; artifactSha256 = $artifact.Identity.asarSha256
    }
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $artifact.Exe
    $psi.Arguments = '--user-data-dir="' + (Join-Path $root 'electron-user-data') + '"'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.EnvironmentVariables.Clear()
    $environment = @{
      SystemRoot = $env:SystemRoot; windir = $env:windir; ComSpec = $env:ComSpec
      PATH = (Join-Path $env:SystemRoot 'System32')
      HOME = (Join-Path $root 'home'); USERPROFILE = (Join-Path $root 'home')
      APPDATA = (Join-Path $root 'appdata'); LOCALAPPDATA = (Join-Path $root 'localappdata')
      TEMP = (Join-Path $root 'tmp'); TMP = (Join-Path $root 'tmp')
      ORBIT_CONFIG_DIR = (Join-Path $root 'config'); ORBIT_PORT = '5953'
      ORBIT_MEMTRACE_DISABLED = '1'; ORBIT_MEMTRACE_PREFLIGHT_DISABLED = 'true'
      ORBIT_MEMTRACE_AUTO_RESTART = '0'; SENTRY_ENABLED = 'false'; ORBIT_SENTRY_DSN_FROM_VAULT = '0'
      HTTP_PROXY = 'http://127.0.0.1:59999'; HTTPS_PROXY = 'http://127.0.0.1:59999'
      ALL_PROXY = 'http://127.0.0.1:59999'; NO_PROXY = '127.0.0.1,localhost'
      SIVANTS_API_URL = 'http://127.0.0.1:59999'; SIVANTS_API_BASE_URL = 'http://127.0.0.1:59999'
    }
    foreach ($entry in $environment.GetEnumerator()) { $psi.EnvironmentVariables[$entry.Key] = [string]$entry.Value }
    Write-Output "Disposable root: $root"
    Write-Output 'Close the packaged window after recording evidence; this script does not stop any other process.'
    $child = [Diagnostics.Process]::Start($psi)
    if ($null -eq $child) { throw 'Packaged process did not start.' }
    $child.WaitForExit()
    Write-Output "Packaged process exited with code $($child.ExitCode). Evidence remains under $root."
    break
  }
}
