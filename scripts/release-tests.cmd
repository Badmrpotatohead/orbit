@echo off
REM --- Release tests before packaging (Windows) --------------------------------
REM Runs the file set CI's `npm run test:default` runs, with the existing
REM known-failure baseline, and stops the release build when a failure is NOT in
REM scripts/test-failure-baseline.json. Called by build-installer.cmd before
REM `npm run build`; safe to run on its own.
REM
REM   scripts\release-tests.cmd                 normal run
REM   set ORBIT_SKIP_RELEASE_TESTS=1            emergency override, then:
REM   scripts\release-tests.cmd                 (requires the typed confirmation)
REM
REM Exit codes: 0 = tests passed, or the override was confirmed and recorded;
REM             1 = tests failed, the override was not confirmed, or the recorded
REM                 skip could not be written.
REM
REM The confirmation is deliberately a typed phrase. The override is never
REM silent: it is written into dist\RELEASE-TESTS-<version>.md as "tests skipped",
REM and scripts\publish-release.mjs accepts that file only as a recorded
REM override.
setlocal
set "RELEASE_TESTS_VERSION=%~1"
if "%RELEASE_TESTS_VERSION%"=="" set "RELEASE_TESTS_VERSION=<version>"
pushd "%~dp0.."

if "%ORBIT_SKIP_RELEASE_TESTS%"=="1" goto :release_tests_skipped

REM The suite prints several hundred KB (tests echo queue migrations) and the
REM Dispatch build log is capped at ~300 KB, so the verdict at the end was cut
REM off: 2.163.52's win lane failed here with no record of which tests. Keep the
REM full output in a file that outlives the release worktree and put only the
REM verdict lines into the build log. build-mac-release.sh does the same.
set "RELEASE_TESTS_LOG_DIR=%USERPROFILE%\.orbit\logs\builds"
REM Tests that exercise this entry point redirect the log somewhere disposable
REM instead of littering the operator's build logs.
if defined ORBIT_RELEASE_TESTS_LOG_DIR set "RELEASE_TESTS_LOG_DIR=%ORBIT_RELEASE_TESTS_LOG_DIR%"
if not exist "%RELEASE_TESTS_LOG_DIR%" mkdir "%RELEASE_TESTS_LOG_DIR%" >nul 2>&1
REM The stamp must be unique per RUN, not per hour: the release gate itself runs
REM tests that spawn this script again, and when both resolved to the same file
REM the nested run could not redirect into the handle the outer run still held,
REM so the gate never started and tests/release-test-gate-7583.test.js failed
REM inside the 2.163.53 Windows build. Time-of-day plus %RANDOM% keeps concurrent
REM runs apart; the file's own timestamp carries the date.
for /f "tokens=1-4 delims=:.," %%a in ("%TIME%") do set "RELEASE_TESTS_STAMP=%%a%%b%%c%%d"
set "RELEASE_TESTS_STAMP=%RELEASE_TESTS_STAMP: =0%"
set "RELEASE_TESTS_SEQ=0"
REM Dispatch calls this without a version argument, and the placeholder
REM "<version>" is not a legal filename, so name that run "current".
set "RELEASE_TESTS_LOG_NAME=%RELEASE_TESTS_VERSION%"
if "%RELEASE_TESTS_LOG_NAME%"=="<version>" set "RELEASE_TESTS_LOG_NAME=current"
REM %RANDOM% is seeded from the clock, so two runs started in the same second
REM can draw the same value; take the first name that is not already on disk.
:release_tests_pick_log
set "RELEASE_TESTS_LOG=%RELEASE_TESTS_LOG_DIR%\release-tests-%RELEASE_TESTS_LOG_NAME%-%RELEASE_TESTS_STAMP%-%RELEASE_TESTS_SEQ%.log"
if exist "%RELEASE_TESTS_LOG%" (
  set /a RELEASE_TESTS_SEQ+=1
  goto :release_tests_pick_log
)
echo Running release tests ^(the CI test:default file set^)...
echo Full output: %RELEASE_TESTS_LOG%
echo.
call node scripts\release-test-gate.mjs > "%RELEASE_TESTS_LOG%" 2>&1
set "RELEASE_TESTS_CODE=%ERRORLEVEL%"
findstr /R /C:"UNBASELINED FAILURE" /C:"Baseline check" /C:"BATCH TIMEOUT" /C:"WEDGED FILE" /C:"CHILD TIMEOUT" /C:"Release tests" /C:"passed [0-9]* failed" "%RELEASE_TESTS_LOG%"
if not "%RELEASE_TESTS_CODE%"=="0" (
  echo.
  echo **************************************************
  echo   RELEASE TESTS FAILED - packaging stopped.
  echo   The new failures are listed above, and in
  echo   dist\RELEASE-TESTS-%RELEASE_TESTS_VERSION%.md
  echo.
  echo   EMERGENCY OVERRIDE ^(recorded as "tests skipped"^):
  echo     set ORBIT_SKIP_RELEASE_TESTS=1
  echo   then run this script again and type the confirmation.
  echo **************************************************
  echo.
  popd
  exit /b 1
)
echo Release tests passed.
echo.
popd
exit /b 0

:release_tests_skipped
echo **************************************************
echo   RELEASE TESTS SKIPPED - EMERGENCY OVERRIDE
echo   ORBIT_SKIP_RELEASE_TESTS=1 is set: the CI test
echo   set will NOT run against this build, and
echo   dist\RELEASE-TESTS-%RELEASE_TESTS_VERSION%.md
echo   will record "tests skipped" for the release record.
echo **************************************************
echo.
set "RELEASE_TESTS_CONFIRM="
set /p "RELEASE_TESTS_CONFIRM=Type SKIP TESTS to confirm, or press Ctrl+C to abort: "
if /I not "%RELEASE_TESTS_CONFIRM%"=="SKIP TESTS" (
  echo *** Confirmation did not match - build cancelled. ***
  echo.
  popd
  exit /b 1
)
call node scripts\release-test-gate.mjs --record-skip
if errorlevel 1 (
  echo *** The recorded skip could not be written - build cancelled. ***
  echo.
  popd
  exit /b 1
)
echo.
popd
exit /b 0
