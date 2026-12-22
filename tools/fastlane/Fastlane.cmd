@echo off
title Orbit Fastlane
cd /d "C:\Sivants Projects\orbit"
echo Starting Orbit Fastlane at http://localhost:4899 ...
echo (Close this window to stop it.)
node tools\fastlane\server.mjs
pause
