; Orbit — NSIS Uninstall Hook
; Stops and removes Windows Services before file deletion.

!macro customUnInstall
  ; Stop and remove Wake Receiver service FIRST
  DetailPrint "Stopping Orbit Wake Receiver service..."
  nsExec::ExecToLog 'sc stop "Orbit Wake Receiver"'
  DetailPrint "Removing Orbit Wake Receiver service..."
  nsExec::ExecToLog 'sc delete "Orbit Wake Receiver"'

  ; Stop and remove Cloudflare Tunnel service
  DetailPrint "Stopping Cloudflare Tunnel service..."
  nsExec::ExecToLog 'sc stop cloudflared'
  DetailPrint "Removing Cloudflare Tunnel service..."
  nsExec::ExecToLog 'cloudflared service uninstall'

  ; Ask user about data cleanup
  MessageBox MB_YESNO|MB_ICONQUESTION "Remove all Orbit data (~/.orbit)? This includes config, vault, queue, and logs." IDYES removeData IDNO keepData
  removeData:
    DetailPrint "Removing Orbit data directory..."
    RMDir /r "$PROFILE\.orbit"
    Goto done
  keepData:
    DetailPrint "Keeping Orbit data directory."
  done:
!macroend
