@echo off
setlocal EnableExtensions
title Reset Orbit (Factory)

set "PROJECTS_ROOT=%USERPROFILE%\Projects"
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$p=Join-Path $env:USERPROFILE '.orbit\config.json'; try { $c=Get-Content -Raw -LiteralPath $p ^| ConvertFrom-Json; $r=[string]$c.projectsRoot; if ($r -and [IO.Path]::IsPathRooted($r)) { [IO.Path]::GetFullPath($r) } } catch {}"`) do set "PROJECTS_ROOT=%%I"
set "QUBIC_DIR=%PROJECTS_ROOT%\Qubic"

echo ==================================================
echo    RESET ORBIT TO FACTORY STATE
echo ==================================================
echo.
echo This PERMANENTLY DELETES all Orbit data on this machine:
echo   - "%USERPROFILE%\.orbit"          (config, projects index, Memtrace, vault, logs)
echo   - "%APPDATA%\Orbit by Sivants"     (app data)
echo   - "%LOCALAPPDATA%\Orbit by Sivants" (cache)
echo   - "%QUBIC_DIR%" (the onboarding demo project only)
echo.
echo Other project directories under "%PROJECTS_ROOT%" are untouched.
echo The Orbit PROGRAM is NOT uninstalled - only its data is wiped.
echo Next launch you'll go through first-run onboarding again.
echo.

set "CONF="
set /p "CONF=Type RESET (all caps) to confirm, anything else cancels: "
if /I not "%CONF%"=="RESET" (
  echo.
  echo Cancelled - nothing was deleted.
  echo.
  pause
  exit /b 0
)

echo.
echo Closing Orbit if it is running...
taskkill /IM "Orbit by Sivants.exe" /F /T >nul 2>&1
timeout /t 2 /nobreak >nul

echo Removing Orbit data...
set "ORBIT_PROJECTS_ROOT=%PROJECTS_ROOT%"
powershell -NoProfile -Command "$root=[IO.Path]::GetFullPath($env:ORBIT_PROJECTS_ROOT).TrimEnd('\'); $qubic=[IO.Path]::GetFullPath((Join-Path $root 'Qubic')); if ($qubic -ne $root -and [IO.Path]::GetFileName($qubic) -eq 'Qubic' -and [IO.Path]::GetDirectoryName($qubic).TrimEnd('\') -eq $root) { Remove-Item -LiteralPath $qubic -Recurse -Force -ErrorAction SilentlyContinue }" 2>nul
rmdir /s /q "%USERPROFILE%\.orbit" 2>nul
rem Electron userData (Chromium profile) lives under the LOWERCASE app name "orbit"
rem — %APPDATA%\orbit — which holds localStorage incl. the Apollo chat cache
rem (orbit_apollo_history), IndexedDB, service worker and cookies. The productName
rem folders below never actually exist; the lowercase ones are the real target.
rmdir /s /q "%APPDATA%\orbit" 2>nul
rmdir /s /q "%LOCALAPPDATA%\orbit" 2>nul
rmdir /s /q "%APPDATA%\Orbit by Sivants" 2>nul
rmdir /s /q "%LOCALAPPDATA%\Orbit by Sivants" 2>nul
rmdir /s /q "%LOCALAPPDATA%\orbit-updater" 2>nul

echo Removing vault master key from Windows Credential Manager...
cmdkey /delete:com.sivants.orbit/vault-master-password >nul 2>&1

echo.
echo Done - Orbit has been reset to a clean state.
echo Launch Orbit to start fresh onboarding.
echo.
pause
exit /b 0
