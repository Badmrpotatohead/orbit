@echo off
setlocal
title Build Orbit Installer
cd /d "C:\Sivants Projects\orbit"

echo ==================================================
echo   BUILD ORBIT INSTALLER
echo   %CD%
echo ==================================================
echo.

REM --- non-blocking prerequisite notes ---
if not exist "C:\Sivants Projects\Image Studio" echo [warn] Image Studio not found at C:\Sivants Projects\Image Studio - its panel will be absent in the build.
if not exist "%USERPROFILE%\.orbit\memtrace-oem-license.key" echo [warn] No key file at %USERPROFILE%\.orbit\memtrace-oem-license.key - Memtrace will be baked KEYLESS.
echo.

REM --- version: prompt, default to auto-incremented patch ---
for /f "usebackq delims=" %%V in (`node scripts\version.mjs current`) do set "CUR=%%V"
for /f "usebackq delims=" %%V in (`node scripts\version.mjs next`) do set "NEXT=%%V"
echo Current version: %CUR%
set /p "VER=Version to build [press Enter for %NEXT%]: "
if "%VER%"=="" set "VER=%NEXT%"
call node scripts\version.mjs set "%VER%"
if errorlevel 1 (
  echo *** Bad version - build cancelled. ***
  echo.
  pause
  exit /b 1
)
echo.
REM --- release tests: CI's test set must be green before anything is packaged ---
call scripts\release-tests.cmd %VER%
if errorlevel 1 (
  echo *** RELEASE TESTS FAILED - packaging stopped. Nothing was built. ***
  echo.
  pause
  exit /b 1
)
echo Building version %VER% (this takes a few minutes)...
echo.

call npm run build
set "ERR=%ERRORLEVEL%"
echo.

if not "%ERR%"=="0" (
  echo **************************************************
  echo   BUILD FAILED  ^(exit code %ERR%^)
  echo   Scroll up to read the error.
  echo **************************************************
  echo.
  pause
  exit /b %ERR%
)

echo Verifying app.asar integrity...
call node scripts\verify-asar.mjs
if errorlevel 1 (
  echo **************************************************
  echo   ASAR INTEGRITY CHECK FAILED - build is corrupt.
  echo   Do NOT install this build. Re-run it - and make
  echo   sure nothing is editing src\ during packaging.
  echo **************************************************
  echo.
  pause
  exit /b 1
)
echo.
echo ==================================================
echo   BUILD SUCCEEDED - version %VER%
echo ==================================================
for %%F in ("dist\Orbit-by-Sivants-Setup*.exe") do echo   Installer: %%~fF
echo.

echo Generating curated release notes...
call node scripts\release-notes.mjs
echo.

REM Tag this build so the NEXT build's release notes have an exact range anchor.
git tag v%VER% >nul 2>&1
if not errorlevel 1 (
  echo Tagged this build as v%VER% ^(local^). Push it when you publish:  git push origin v%VER%
) else (
  echo [note] tag v%VER% already exists - left as-is.
)
echo.

echo NOTE: package.json version was set to %VER% but NOT committed.
echo       Commit it when convenient so the repo matches the shipped build.
echo       Release notes: dist\RELEASE-NOTES-%VER%.md
echo.

set "PUB="
set /p "PUB=Upload this VERIFIED build to a DRAFT release on orbit-releases now? [y/N]: "
if /I "%PUB%"=="y" (
  echo Publish requires the exact Dispatch --build-id; this installer no longer infers the latest verified build.
  call node scripts\publish-release.mjs
) else (
  echo Skipped publishing. Publish later with:  npm run publish:release -- --build-id ^<Dispatch-build-id^>
)
echo.
echo Opening the dist folder so you can grab the installer...
start "" "%CD%\dist"
echo.
pause
