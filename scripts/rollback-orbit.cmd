@echo off
setlocal EnableExtensions
title Roll Back Orbit

rem ===========================================================================
rem #7582 - Orbit rollback shortcut.
rem
rem Works in two places and does the same thing in both:
rem   * from a checkout   - <repo>\scripts\rollback-orbit.cmd
rem   * from an install   - <install>\resources\rollback-orbit.cmd (Start menu)
rem
rem It runs the SAME CLI the `npm run rollback` script runs. Nothing here
rem decides which release to install: the CLI resolves the newest published
rem release older than the installed build, downloads it, verifies its sha512
rem against that release's own latest.yml, snapshots your data, and only then
rem runs the installer silently (`--updated /S`, exactly like an auto-update).
rem ===========================================================================

set "HERE=%~dp0"
set "ENTRY=%HERE%rollback-orbit.mjs"
set "PACKAGED_ASAR=%HERE%app.asar"

if exist "%PACKAGED_ASAR%" goto packaged
if exist "%HERE%..\src\rollback.js" goto checkout
echo.
echo   Could not find the Orbit rollback entry point next to this script
echo   (%HERE%).
echo.
echo   Run it from a source checkout instead:
echo     cd "C:\path\to\Orbit"
echo     npm run rollback -- --dry-run
echo.
pause
exit /b 2

rem ---------------------------------------------------------------------------
:checkout
where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   Node.js was not found on PATH, and this copy of the script runs from a
  echo   checkout, so it needs node.
  echo.
  echo   Install Node, or run it through Orbit's own runtime from an installed
  echo   build: Start menu -^> Roll Back Orbit.
  echo.
  pause
  exit /b 2
)
node "%ENTRY%" %*
set "CODE=%ERRORLEVEL%"
goto done

rem ---------------------------------------------------------------------------
:packaged
rem The installed app.asar carries the whole CLI. Orbit's own Electron binary
rem runs it as Node (ELECTRON_RUN_AS_NODE=1), which is also the only runtime on
rem the machine guaranteed to understand the asar.
set "APP_EXE=%HERE%..\Orbit by Sivants.exe"
set "ASAR_ENTRY=%PACKAGED_ASAR%\scripts\rollback-orbit.mjs"
if not exist "%APP_EXE%" (
  echo.
  echo   Could not find the Orbit executable next to %HERE%.
  echo   Expected: %APP_EXE%
  echo.
  pause
  exit /b 2
)
echo Running Orbit's rollback from the installed build...
echo   %APP_EXE%
echo   %ASAR_ENTRY%
echo.
set ELECTRON_RUN_AS_NODE=1
"%APP_EXE%" "%ASAR_ENTRY%" %*
set "CODE=%ERRORLEVEL%"
set ELECTRON_RUN_AS_NODE=
goto done

rem ---------------------------------------------------------------------------
:done
echo.
if "%CODE%"=="0" (
  echo Rollback finished. Orbit will restart through the installer.
) else (
  echo Rollback exited with code %CODE%. Read the messages above for the reason.
  echo Nothing was installed if the hash check or the snapshot failed.
)
echo.
pause
exit /b %CODE%
