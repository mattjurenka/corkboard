; electron-builder's NSIS include (build/installer.nsh, read by default).
;
; Uninstalling asks whether this PC's corkboard data goes too, no by default
; and no when silent. Not on an update, which runs the old uninstaller.
; The data: state, data and cache (bridge/dirs.ts) and fleet's distro
; (bridge/wsl.ts) in %LOCALAPPDATA%\corkboard, the window's profile in
; %APPDATA%\corkboard, electron-updater's downloads, and settings.json
; (nvim settings.lua) in %USERPROFILE%\.config\corkboard.

!macro customUnInstall
  ${ifNot} ${isUpdated}
    SetShellVarContext current
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove your corkboard data on this PC?$\r$\n$\r$\nThis PC's account keys, boards, memory and settings, and the fleet WSL distro, in:$\r$\n  $LOCALAPPDATA\corkboard$\r$\n  $APPDATA\corkboard$\r$\n  $LOCALAPPDATA\corkboard-updater$\r$\n  $PROFILE\.config\corkboard" /SD IDNO IDNO corkboard_keep
      ; The distro whose disk is ours, before its disk goes.
      ${if} ${FileExists} "$LOCALAPPDATA\corkboard\wsl\fleet\ext4.vhdx"
        nsExec::Exec 'wsl.exe --unregister fleet'
        Pop $0
      ${endIf}
      RMDir /r "$LOCALAPPDATA\corkboard"
      RMDir /r "$APPDATA\corkboard"
      RMDir /r "$LOCALAPPDATA\corkboard-updater"
      RMDir /r "$PROFILE\.config\corkboard"
    corkboard_keep:
  ${endIf}
!macroend
