' Orbit launcher — Electron via main.js which spawns the server as child process
' No console window flash
Set WshShell = CreateObject("WScript.Shell")

Dim orbitDir, electronExe, nodeExe, sweepScript
orbitDir    = "C:\Sivants Projects\orbit"
electronExe = orbitDir & "\node_modules\electron\dist\electron.exe"
nodeExe      = "node.exe"
sweepScript  = orbitDir & "\scripts\kill-stale-orbit.mjs"

' Run the ownership-aware stale-process sweep hidden and wait for it to finish.
' Quoting is required because both the checkout and script paths may contain spaces.
Dim sweepCommand
sweepCommand = """" & nodeExe & """ """ & sweepScript & """"
WshShell.Run sweepCommand, 0, True

' electron.exe loads package.json "main" → electron/main.js
' main.js spawns the Node server, waits for ready, then loads the live dashboard
WshShell.Run """" & electronExe & """ """ & orbitDir & """", 0, False

Set WshShell = Nothing
