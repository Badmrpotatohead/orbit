<#
  Orbit compute launcher - uninstall (prompt #8621). Run elevated.

  Stops and deletes the service (its Job Objects die with it, killing any
  running job), removes the worker firewall rules, then runs the launcher's
  --uninstall: kills any process left running as the worker, removes the
  worker's logon rights and account, and deletes %ProgramData%\OrbitCompute
  (job directories, key, config). Finally removes the install directory.
#>
[CmdletBinding()]
param()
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
  throw 'Uninstalling the compute launcher needs administrator rights.'
}
$serviceName = 'OrbitComputeLauncher'
$dest = Join-Path $env:ProgramFiles 'Orbit Compute Launcher'
$exe = Join-Path $dest 'OrbitComputeLauncher.exe'

if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  $deleted = Invoke-Native sc.exe @('delete', $serviceName)
  if ($deleted.ExitCode -ne 0) { throw "sc.exe delete failed ($($deleted.ExitCode)): $($deleted.Stdout) $($deleted.Stderr)" }
}
Get-NetFirewallRule -Name 'Orbit Compute Worker - block outbound', 'Orbit Compute Worker - block inbound' -ErrorAction SilentlyContinue |
  Remove-NetFirewallRule
# A leftover from a hostile-suite escape attempt; usually absent, so its exit code is ignored.
Invoke-Native schtasks.exe @('/delete', '/tn', 'OrbitComputeEscape', '/f') | Out-Null
if (Test-Path $exe) {
  $result = Invoke-Native $exe @('--uninstall')
  if ($result.ExitCode -ne 0) { throw "launcher --uninstall failed ($($result.ExitCode)): $($result.Stderr) $($result.Stdout)" }
}
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
Write-Output '{"uninstalled":true}'
