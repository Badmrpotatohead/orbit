# Rebuild native Node modules for Electron.
# Run from the Orbit project root. Requires VS Build Tools 2022.
# If Spectre-mitigated libs are missing, install them first.

$vsInstaller = "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vs_installer.exe"
$buildToolsPath = "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"

if (Test-Path $vsInstaller) {
  Write-Host "Installing Spectre-mitigated libraries (this may take a minute)..."
  $proc = Start-Process -FilePath $vsInstaller `
    -ArgumentList "modify --installPath `"$buildToolsPath`" --add Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre --passive --wait" `
    -Wait -PassThru
  if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
    Write-Warning "VS installer exited with code $($proc.ExitCode) — Spectre libs may already be present, continuing..."
  }
} else {
  Write-Warning "VS installer not found at $vsInstaller — skipping Spectre lib install."
}

Write-Host "Rebuilding node-pty for Electron..."
npx electron-rebuild -f -w node-pty

if (Test-Path ".\node_modules\node-pty\build\Release\pty.node") {
  Write-Host "Done. pty.node built successfully. Restart Orbit."
} else {
  Write-Error "Build failed — pty.node not found."
}
