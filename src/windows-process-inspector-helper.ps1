$ErrorActionPreference = 'Stop'

# The client reads this pipe with setEncoding('utf8'). Windows PowerShell defaults
# [Console]::Out to the console code page, so any character that originates INSIDE
# PowerShell and cannot be represented there leaves as code-page bytes that are not
# valid UTF-8. Node turns those into U+FFFD, and the byte-level damage breaks the
# JSON STRUCTURE rather than merely the character: measured 2026-08-20, a real
# response failed to parse at position 476 of 7485 because a process command line
# carried the em dash from Orbit's own "[ORBIT SYSTEM — read before anything else]"
# preamble. The client reported only INSPECTOR_MALFORMED_RESPONSE, the identity was
# refused, and the queue row wedged.
#
# Note this is invisible to a round-trip test: a value echoed back from a request
# is byte-transparent, decoded and re-encoded through the same code page. Only
# PowerShell-originated content (a CIM command line, an executable path) shows it.
#
# UTF8Encoding($false) = no BOM. A BOM here would itself make the first line
# unparseable. Input is pinned for symmetry; guarded because setting it can throw
# when the handle is redirected rather than a console.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$AllowedNames = @{
  'agy.exe' = $true
  'claude.exe' = $true
  'cmd.exe' = $true
  'codex.exe' = $true
  'codewhale.exe' = $true
  'conhost.exe' = $true
  'electron.exe' = $true
  'git.exe' = $true
  'memcore-server.exe' = $true
  'memcortex-daemon.exe' = $true
  'memtrace.exe' = $true
  'node.exe' = $true
  'orbit.exe' = $true
  'powershell.exe' = $true
  'pwsh.exe' = $true
}

function Require-Pid($Value) {
  $PidValue = 0
  if (-not [int]::TryParse([string]$Value, [ref]$PidValue) -or $PidValue -le 0) {
    throw 'invalid_pid'
  }
  return $PidValue
}

function Require-Name($Value, $Optional = $false) {
  $NameValue = ([string]$Value).Trim().ToLowerInvariant()
  if ($Optional -and -not $NameValue) { return $null }
  if (-not $AllowedNames.ContainsKey($NameValue)) { throw 'invalid_name' }
  return $NameValue
}

function Convert-Process($Process) {
  if (-not $Process) { return $null }
  $StartedAt = $null
  if ($Process.CreationDate) {
    $StartedAt = $Process.CreationDate.ToUniversalTime().ToString('o')
  }
  return [ordered]@{
    pid = [int]$Process.ProcessId
    parentPid = [int]$Process.ParentProcessId
    name = [string]$Process.Name
    executablePath = [string]$Process.ExecutablePath
    commandLine = [string]$Process.CommandLine
    startedAt = $StartedAt
    sessionId = if ($null -eq $Process.SessionId) { $null } else { [int]$Process.SessionId }
    workingSetBytes = if ($Process.WorkingSetSize) { [long]$Process.WorkingSetSize } else { $null }
    cpuSeconds = if ($null -ne $Process.KernelModeTime -and $null -ne $Process.UserModeTime) { [double](([long]$Process.KernelModeTime + [long]$Process.UserModeTime) / 10000000.0) } else { $null }
    ioReadOperations = if ($null -eq $Process.ReadOperationCount) { $null } else { [long]$Process.ReadOperationCount }
    ioWriteOperations = if ($null -eq $Process.WriteOperationCount) { $null } else { [long]$Process.WriteOperationCount }
    ioOtherOperations = if ($null -eq $Process.OtherOperationCount) { $null } else { [long]$Process.OtherOperationCount }
    ioReadBytes = if ($null -eq $Process.ReadTransferCount) { $null } else { [long]$Process.ReadTransferCount }
    ioWriteBytes = if ($null -eq $Process.WriteTransferCount) { $null } else { [long]$Process.WriteTransferCount }
    ioOtherBytes = if ($null -eq $Process.OtherTransferCount) { $null } else { [long]$Process.OtherTransferCount }
  }
}

function Get-Identity($Arguments) {
  $PidValue = Require-Pid $Arguments.pid
  $Filter = 'ProcessId = ' + $PidValue
  $Process = Get-CimInstance -ClassName Win32_Process -Filter $Filter -ErrorAction Stop | Select-Object -First 1
  return Convert-Process $Process
}

function Find-ByName($Arguments) {
  $NameValue = Require-Name $Arguments.name
  $MaxResults = [Math]::Min(256, [Math]::Max(1, [int]$Arguments.maxResults))
  $Filter = "Name = '$NameValue'"
  $Rows = @(Get-CimInstance -ClassName Win32_Process -Filter $Filter -ErrorAction Stop)
  return @($Rows | Select-Object -First $MaxResults | ForEach-Object { Convert-Process $_ })
}

function Get-Descendants($Arguments) {
  $RootPid = Require-Pid $Arguments.rootPid
  $NameValue = Require-Name $Arguments.name $true
  $MaxResults = [Math]::Min(256, [Math]::Max(1, [int]$Arguments.maxResults))
  $All = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
  $Known = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$Known.Add($RootPid)
  $Queue = New-Object 'System.Collections.Generic.Queue[int]'
  $Queue.Enqueue($RootPid)
  $Results = New-Object 'System.Collections.Generic.List[object]'
  while ($Queue.Count -gt 0 -and $Results.Count -lt $MaxResults) {
    $Parent = $Queue.Dequeue()
    foreach ($Process in $All) {
      if ([int]$Process.ParentProcessId -ne $Parent) { continue }
      $ChildPid = [int]$Process.ProcessId
      if (-not $Known.Add($ChildPid)) { continue }
      $Queue.Enqueue($ChildPid)
      if (-not $NameValue -or ([string]$Process.Name).ToLowerInvariant() -eq $NameValue) {
        $Results.Add((Convert-Process $Process))
        if ($Results.Count -ge $MaxResults) { break }
      }
    }
  }
  return @($Results | ForEach-Object { $_ })
}

while ($null -ne ($Line = [Console]::In.ReadLine())) {
  if (-not $Line) { continue }
  $Request = $null
  try {
    if ($Line.Length -gt 16384) { throw 'request_too_large' }
    $Request = $Line | ConvertFrom-Json
    $RequestId = [string]$Request.requestId
    $GenerationId = [string]$Request.generationId
    if (-not $RequestId -or $RequestId.Length -gt 80) { throw 'invalid_request_id' }
    if (-not $GenerationId -or $GenerationId.Length -gt 80) { throw 'invalid_generation_id' }
    $Deadline = [long]$Request.deadlineMs
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt $Deadline) { throw 'deadline_expired' }
    switch ([string]$Request.operation) {
      'get_process_identity' { $Result = Get-Identity $Request.arguments }
      'find_processes_by_name' { $Result = Find-ByName $Request.arguments }
      'get_descendants' { $Result = Get-Descendants $Request.arguments }
      default { throw 'invalid_operation' }
    }
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt $Deadline) { throw 'deadline_expired' }
    $Response = [ordered]@{ requestId = $RequestId; generationId = $GenerationId; ok = $true; result = $Result }
  } catch {
    $Response = [ordered]@{
      requestId = if ($Request) { [string]$Request.requestId } else { $null }
      generationId = if ($Request) { [string]$Request.generationId } else { $null }
      ok = $false
      error = 'inspection_failed'
    }
  }
  [Console]::Out.WriteLine(($Response | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}
