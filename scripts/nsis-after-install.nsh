!macro customHeader
  ShowInstDetails show
!macroend

!macro orbitWipeData
  ; COMPLETE teardown: data folders + Electron userData + the electron-updater
  ; download cache + the vault master key that keytar stores in Windows Credential
  ; Manager (a folder delete never removes that).
  ;
  ; IMPORTANT: the Electron userData (Chromium profile) lives under the LOWERCASE
  ; app name — app.getName() is "orbit" — i.e. %APPDATA%\orbit, NOT
  ; "%APPDATA%\Orbit by Sivants" (that productName folder never exists). That profile
  ; holds localStorage — including the Apollo chat cache `orbit_apollo_history` — plus
  ; IndexedDB, service worker, cookies and caches. Targeting the wrong name is why a
  ; "clean install" left the Apollo conversation intact across reinstalls.
  nsExec::Exec 'taskkill /IM "Orbit by Sivants.exe" /F /T'
  Pop $0
  RMDir /r "$PROFILE\.orbit"
  RMDir /r "$APPDATA\orbit"
  RMDir /r "$LOCALAPPDATA\orbit"
  ; Harmless legacy no-ops (these productName folders are not actually created):
  RMDir /r "$APPDATA\Orbit by Sivants"
  RMDir /r "$LOCALAPPDATA\Orbit by Sivants"
  RMDir /r "$LOCALAPPDATA\orbit-updater"
  nsExec::Exec 'cmd.exe /c cmdkey /delete:com.sivants.orbit/vault-master-password'
  Pop $0
!macroend

!macro customInstall
  ; Interactive installs only — offer a clean install. Auto-update runs the installer
  ; SILENTLY, so IfSilent skips this prompt.
  ; Default is No = install over the top / keep existing data.
  IfSilent orbit_skip_clean
    MessageBox MB_YESNO|MB_ICONQUESTION "Clean install?$\n$\nYes  =  remove ALL data from any previous Orbit installation first (config, projects, Memtrace data, vault, and logs) for a completely fresh start.$\n$\nNo  =  keep your existing data and install over the top. Recommended for a normal update." /SD IDNO IDNO orbit_skip_clean
    DetailPrint "Clean install requested — removing previous Orbit data..."
    !insertmacro orbitWipeData
  orbit_skip_clean:
  DetailPrint "Almost there — finishing setup, this takes 2–3 minutes…"
  DetailPrint "Installing Orbit — extraction may pause around 70% for 2-3 minutes."
  DetailPrint "This is normal. Native modules are unpacking."
  DetailPrint ""
  ; Bundled factory-reset helper (alpha testers: wipes Orbit data WITHOUT uninstalling)
  CreateShortcut "$SMPROGRAMS\Reset Orbit (Factory).lnk" "$INSTDIR\resources\reset-orbit.cmd"
  ; #7582 - one-click rollback, for when the dashboard will not open. Runs the
  ; same CLI `npm run rollback` runs: verifies the older release's sha512,
  ; snapshots data, then installs it silently over the top.
  CreateShortcut "$SMPROGRAMS\Roll Back Orbit.lnk" "$INSTDIR\resources\rollback-orbit.cmd"
!macroend

!macro customUnInstall
  Delete "$SMPROGRAMS\Reset Orbit (Factory).lnk"
  Delete "$SMPROGRAMS\Roll Back Orbit.lnk"
  ; During a SILENT uninstall (electron-updater replacing the app on auto-update)
  ; NEVER touch user data. Only offer the wipe on an interactive uninstall.
  IfSilent orbit_keep_data 0
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "Also remove all Orbit data and settings?$\n$\nThis permanently deletes your Orbit config, project index, Memtrace data, vault, and logs (the .orbit folder and app data).$\n$\nChoose No to keep them for a future reinstall." /SD IDNO IDNO orbit_keep_data
    DetailPrint "Removing all Orbit data and settings..."
    !insertmacro orbitWipeData
  orbit_keep_data:
!macroend
