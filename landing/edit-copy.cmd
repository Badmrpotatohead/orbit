@echo off
REM Opens the site copy editor.
REM
REM Starts the Astro dev server for the marketing site and opens /admin in your
REM browser. Edits save straight into src/content/site.json in this working copy
REM and the homepage hot-reloads with them. Nothing is published until you commit.
REM
REM Close this window to stop the server.

cd /d "%~dp0"

echo Starting the copy editor...
echo.
echo   Editor:   http://localhost:4321/admin
echo   Homepage: http://localhost:4321/
echo.
echo Close this window when you are done.
echo.

REM Give the dev server a moment to bind before the browser opens.
start "" /b cmd /c "timeout /t 4 /nobreak >nul & start """" http://localhost:4321/admin"

call npm run dev -- --port 4321 --strictPort
