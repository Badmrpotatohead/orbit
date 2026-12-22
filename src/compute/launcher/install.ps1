<#
  Orbit compute launcher - one-time install with admin consent (prompt #8621).

  Run elevated. scripts/compute-launcher.mjs install starts this through UAC and
  passes the owner's SID, so the launcher serves the signed-in Orbit user even when
  the elevation prompt is answered with a different administrator account.

  What it does, in order (any failure stops the install):
    1. compiles OrbitComputeLauncher.cs with the .NET Framework compiler;
    2. copies the launcher and the bundled template scripts to
       "%ProgramFiles%\Orbit Compute Launcher" (admin-writable only);
    3. runs the launcher's --install: creates the OrbitComputeWorker account
       (random password, DPAPI machine-protected, SYSTEM-only), grants it batch
       logon and denies interactive, network, RDP and service logon, writes the
       owner-only pipe key, the config (template hashes pinned) and the jobs root
       under %ProgramData%\OrbitCompute;
    4. adds Windows Firewall rules blocking all inbound and outbound traffic for
       the worker SID;
    5. registers and starts the OrbitComputeLauncher service (LocalSystem),
       which runs its contained self-test before accepting any job.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$OwnerSid,
  [Parameter(Mandatory = $true)][string]$OwnerProfile,
  [string]$BlenderExe,
  [string]$UnrealExe,
  [string]$NodeExe,
  [ValidateSet('appcontainer', 'account')][string]$Layer = 'appcontainer',
  [int]$MemoryLimitMb = 16384
)
$ErrorActionPreference = 'Stop'

# #8625: under Windows PowerShell 5.1 with $ErrorActionPreference = 'Stop', any stderr from a
# native command (or a redirect of it) is a terminating NativeCommandError, so a harmless
# "task not found" aborted the uninstall. Native commands run through this instead: stderr is
# collected as text and the exit code is checked explicitly. Behaves the same under pwsh 7.
function Invoke-Native {
  param([Parameter(Mandatory = $true)][string]$FilePath, [string[]]$Arguments = @())
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $FilePath @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  [pscustomobject]@{
    ExitCode = $code
    Stdout = (@($output | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) -join "`n")
    Stderr = (@($output | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) -join "`n")
  }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'The compute launcher install needs administrator rights. Run it from an elevated prompt.'
}
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$templates = Join-Path $repoRoot 'src\jobs\templates\blender'
$dest = Join-Path $env:ProgramFiles 'Orbit Compute Launcher'
$exe = Join-Path $dest 'OrbitComputeLauncher.exe'
$serviceName = 'OrbitComputeLauncher'

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing -and -not ($NodeExe -or $BlenderExe -or $UnrealExe)) { throw 'Select a worker to install.' }
if ($NodeExe -and ($Layer -ne 'appcontainer' -or (Split-Path -Leaf $NodeExe) -ne 'node.exe')) {
  throw 'Node jobs require AppContainer and a standalone Node executable.'
}
if ($NodeExe) {
  $version = [version](Get-Item -LiteralPath $NodeExe).VersionInfo.ProductVersion.Split('-')[0]
  if ($version -lt [version]'22.13') { throw 'Node jobs require Node 22.13 or newer.' }
}
if ($existing) {
  $configPath = Join-Path $env:ProgramData 'OrbitCompute\config.json'
  $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
  if ($config.OwnerSid -ne $OwnerSid -or $config.Layer -ne 'appcontainer') {
    throw 'The existing worker must belong to this Windows account and use AppContainer.'
  }
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw ".NET Framework 4 compiler not found at $csc" }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dest 'templates') | Out-Null
$compiledPath = if ($existing) { Join-Path $dest 'OrbitComputeLauncher.new.exe' } else { $exe }
$compiled = Invoke-Native $csc @('-nologo', '-target:exe', '-platform:x64', '-optimize', "-out:$compiledPath",
  '-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll', '-r:System.Core.dll',
  (Join-Path $PSScriptRoot 'OrbitComputeLauncher.cs'))
if ($compiled.ExitCode -ne 0) { throw "compiling the launcher failed: $($compiled.Stdout) $($compiled.Stderr)" }
$installArgs = @{
  nodeJobs = [bool]$NodeExe
  ownerSid = $OwnerSid; ownerProfile = $OwnerProfile; blenderExe = $BlenderExe; unrealExe = $UnrealExe; layer = $Layer; memoryLimitMb = $MemoryLimitMb
} | ConvertTo-Json -Compress
# #8625: base64, because Windows PowerShell 5.1 strips the quotes from a JSON argument.
$installB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($installArgs))

# Refresh the engine policy with the same validator and manifest as a fresh
# installation. Keep the account, pipe key, firewall rules and job store.
$templateDir = Join-Path $dest 'templates'
$workerFiles = @(Get-ChildItem -LiteralPath $templates -File | Where-Object { $_.Extension -in '.py','.json' })
$workerFiles += Get-Item -LiteralPath (Join-Path $repoRoot 'src\jobs\templates\unreal_frame.py')
if ($NodeExe) {
  $workerFiles += Get-Item -LiteralPath $NodeExe
  $workerFiles += Get-Item -LiteralPath (Join-Path $repoRoot 'src\jobs\templates\node-worker.mjs')
}
if ($existing) {
  $backup = Join-Path $dest ('previous-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $backup | Out-Null
  $files = @($exe, $configPath) + @($workerFiles | ForEach-Object { Join-Path $templateDir $_.Name })
  $restore = @($files | Where-Object { Test-Path -LiteralPath $_ })
  foreach ($file in $restore) { Copy-Item -LiteralPath $file -Destination $backup -Force }
  Stop-Service -Name $serviceName -ErrorAction Stop
}
try {
  foreach ($file in $workerFiles) { Copy-Item -LiteralPath $file.FullName -Destination $templateDir -Force }
  if ($existing) {
    $refresh = Invoke-Native $compiledPath @('--refresh-b64', $installB64)
    if ($refresh.ExitCode -ne 0) { throw "Worker update failed: $($refresh.Stderr) $($refresh.Stdout)" }
    Copy-Item -LiteralPath $compiledPath -Destination $exe -Force
    Start-Service -Name $serviceName -ErrorAction Stop
  }
} catch {
  if ($existing) {
    foreach ($file in $restore) {
      Copy-Item -LiteralPath (Join-Path $backup (Split-Path -Leaf $file)) -Destination $file -Force
    }
    Start-Service -Name $serviceName
  }
  throw
}
if ($existing) {
  foreach ($file in $restore) { Remove-Item -LiteralPath (Join-Path $backup (Split-Path -Leaf $file)) }
  Remove-Item -LiteralPath $backup
  Remove-Item -LiteralPath $compiledPath
  return
}
$install = Invoke-Native $exe @('--install-b64', $installB64)
if ($install.ExitCode -ne 0) { throw "launcher --install failed ($($install.ExitCode)): $($install.Stderr) $($install.Stdout)" }
$installed = $install.Stdout | ConvertFrom-Json
$workerSid = $installed.workerSid

$sddl = "D:(A;;CC;;;$workerSid)"
New-NetFirewallRule -DisplayName 'Orbit Compute Worker - block outbound' -Name 'Orbit Compute Worker - block outbound' `
  -Direction Outbound -Action Block -Profile Any -LocalUser $sddl -Enabled True | Out-Null
New-NetFirewallRule -DisplayName 'Orbit Compute Worker - block inbound' -Name 'Orbit Compute Worker - block inbound' `
  -Direction Inbound -Action Block -Profile Any -LocalUser $sddl -Enabled True | Out-Null

New-Service -Name $serviceName -BinaryPathName "`"$exe`" --service" -DisplayName 'Orbit Compute Launcher' `
  -Description 'Runs shared compute jobs for Orbit as an isolated worker account.' -StartupType Automatic | Out-Null
$recovery = Invoke-Native sc.exe @('failure', $serviceName, 'reset=', '86400', 'actions=', 'restart/5000/restart/30000//')
if ($recovery.ExitCode -ne 0) { throw "sc.exe failure failed ($($recovery.ExitCode)): $($recovery.Stdout) $($recovery.Stderr)" }
Start-Service -Name $serviceName
Write-Output (@{ installed = $true; workerSid = $workerSid; jobsRoot = $installed.jobsRoot; installDir = $dest; layer = $Layer } | ConvertTo-Json -Compress)
