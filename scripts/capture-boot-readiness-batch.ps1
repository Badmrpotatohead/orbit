param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('before', 'after')]
  [string]$Phase,
  [int]$Runs = 5,
  [int]$Seconds = 90
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$electronPath = (Resolve-Path (Join-Path $repoRoot 'node_modules\electron\dist\electron.exe')).Path
$outputDir = Join-Path $repoRoot "context\audits\boot-readiness-5759-profiles\$Phase"
New-Item -ItemType Directory -Force $outputDir | Out-Null

function Stop-OrbitBoot {
  $rootProcesses = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'electron.exe' -and
    $_.ExecutablePath -eq $electronPath -and
    ($_.CommandLine -match '"\."' -or $_.CommandLine -match [regex]::Escape($repoRoot))
  }
  foreach ($process in $rootProcesses) {
    if ($process.ParentProcessId -notin $rootProcesses.ProcessId) {
      Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
  Start-Sleep -Seconds 3
}

Push-Location $repoRoot
try {
  for ($run = 1; $run -le $Runs; $run++) {
    Stop-OrbitBoot

    $relativeProfile = "context/audits/boot-readiness-5759-profiles/$Phase/boot-$run.cpuprofile"
    $profileStdout = Join-Path $outputDir "boot-$run-profile.txt"
    $profileStderr = Join-Path $outputDir "boot-$run-profile.err.txt"
    $timingFile = Join-Path $outputDir "boot-$run-navigation.json"
    $responsivenessFile = Join-Path $outputDir "boot-$run-responsiveness.json"
    $gateLogFile = Join-Path $outputDir "boot-$run-gate.log"

    $profiler = Start-Process -FilePath 'node.exe' `
      -ArgumentList @('scripts/capture-boot-cpu-profile.mjs', "--seconds=$Seconds", "--out=$relativeProfile") `
      -WorkingDirectory $repoRoot -WindowStyle Hidden `
      -RedirectStandardOutput $profileStdout -RedirectStandardError $profileStderr -PassThru
    Start-Sleep -Seconds 2
    Start-Process -FilePath $electronPath -ArgumentList @('.') -WorkingDirectory $repoRoot | Out-Null

    $timing = $null
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
      Start-Sleep -Seconds 2
      try {
        $candidate = & node scripts/measure-renderer-navigation-timing.mjs 2>$null
        if ($candidate) {
          $parsed = $candidate | ConvertFrom-Json
          if ($null -ne $parsed.firstContentfulPaintMs) {
            $timing = $candidate
            break
          }
        }
      } catch {
        # The dashboard renderer does not exist yet.
      }
    }
    if (-not $timing) {
      $timing = '{"error":"first-contentful-paint-not-observed"}'
    }
    Set-Content -LiteralPath $timingFile -Value $timing
    if ($Phase -eq 'after' -and $timing -notmatch '"error"') {
      try {
        $responsiveness = & node scripts/measure-renderer-responsiveness.mjs --duration=30000 2>$null
        Set-Content -LiteralPath $responsivenessFile -Value $responsiveness
      } catch {
        Set-Content -LiteralPath $responsivenessFile -Value '{"error":"responsiveness-measurement-failed"}'
      }
    }

    while (Get-Process -Id $profiler.Id -ErrorAction SilentlyContinue) {
      try {
        Wait-Process -Id $profiler.Id -Timeout 20 -ErrorAction Stop
      } catch {
        Write-Output "[$Phase $run/$Runs] profiler still recording"
      }
    }
    $orbitLogPath = Join-Path $env:USERPROFILE '.orbit\orbit.log'
    if (Test-Path -LiteralPath $orbitLogPath) {
      Select-String -LiteralPath $orbitLogPath -SimpleMatch '[boot-readiness]' |
        Select-Object -Last 80 |
        ForEach-Object { $_.Line } |
        Set-Content -LiteralPath $gateLogFile
    }
    Write-Output "[$Phase $run/$Runs] $timing"
  }
} finally {
  Stop-OrbitBoot
  Pop-Location
}
