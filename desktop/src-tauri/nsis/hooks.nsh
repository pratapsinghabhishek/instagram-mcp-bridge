; hooks.nsh — custom NSIS installer/uninstaller hooks for Instagram Bridge.
;
; Wired in tauri.conf.json: bundle.windows.nsis.installerHooks.
; Tauri's NSIS template calls these macros (names are fixed by Tauri):
;   NSIS_HOOK_PREINSTALL / NSIS_HOOK_POSTINSTALL
;   NSIS_HOOK_PREUNINSTALL / NSIS_HOOK_POSTUNINSTALL
;
; Product rules implemented here:
;  * Easy to find: a Desktop icon is ALWAYS created (plus the template's
;    Start Menu entry, so Windows search finds "Instagram Bridge"), and the
;    template registers the uninstaller so the app appears in
;    Settings > Apps > Installed apps. Per-user install: no admin prompt.
;  * Easy clean delete: uninstalling removes EVERYTHING by default — app
;    folder, settings folder (%APPDATA%\InstagramPostingBridge), desktop
;    icon, Start Menu entry, every auto-start entry (shell + wake + relay),
;    AI-client config entries and server-side web relay (the last two via
;    the sidecar's --uninstall-cleanup, run before any file is deleted).
;    Keeping settings is an explicit opt-in only: the prompt below defaults
;    to "No" (delete all), and a silent uninstall always deletes all.
;
; The main executable and sidecar names below must stay in sync with
; tauri.conf.json (productName) and bundle.externalBin.

Var KeepSettings

!macro NSIS_HOOK_PREINSTALL
  ; An update/reinstall must be able to overwrite the exe + sidecar, so stop
  ; any running copy first (tray app: it may be running hidden).
  nsExec::ExecToLog 'taskkill /IM "Instagram Bridge.exe" /F'
  nsExec::ExecToLog 'taskkill /IM "instagram-bridge-core.exe" /F'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  SetShellVarContext current
  ; Desktop icon — always, no checkbox. This is the manual-mode launcher.
  CreateShortcut "$DESKTOP\Instagram Bridge.lnk" "$INSTDIR\Instagram Bridge.exe" "" "$INSTDIR\Instagram Bridge.exe" 0
  ; Start Menu entry (Windows search finds the app by name). The template
  ; also creates one; creating it here too is idempotent and guarantees it.
  CreateDirectory "$SMPROGRAMS\Instagram Bridge"
  CreateShortcut "$SMPROGRAMS\Instagram Bridge\Instagram Bridge.lnk" "$INSTDIR\Instagram Bridge.exe" "" "$INSTDIR\Instagram Bridge.exe" 0
  CreateShortcut "$SMPROGRAMS\Instagram Bridge\Uninstall Instagram Bridge.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\uninstall.exe" 0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Default: delete everything. Keep-settings is explicit opt-in only.
  StrCpy $KeepSettings "0"
  IfSilent keep_prompt_done
  MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "Keep your Instagram Bridge settings (token and config) so reinstalling reconnects instantly?$\r$\n$\r$\nChoose No to delete EVERYTHING: settings, auto-start, AI-tool entries and web access. (Recommended for a clean removal.)" IDYES keep_yes IDNO keep_prompt_done
  keep_yes:
    StrCpy $KeepSettings "1"
  keep_prompt_done:

  ; Stop the tray app + sidecar so files are not locked and nothing
  ; rewrites settings while cleanup runs.
  nsExec::ExecToLog 'taskkill /IM "Instagram Bridge.exe" /F'
  nsExec::ExecToLog 'taskkill /IM "instagram-bridge-core.exe" /F'
  Sleep 500

  ; Core cleanup BEFORE the template deletes any files: removes the
  ; instagram-bridge entry from AI client configs, removes wake/relay/shell
  ; auto-start entries, disables the web relay server-side (best effort),
  ; and deletes the settings folder + credential-store entries unless
  ; --keep-settings. Exit 0 = clean, 2 = partial (we still continue; the
  ; belt-and-braces deletions in POSTUNINSTALL cover the local leftovers).
  IfFileExists "$INSTDIR\instagram-bridge-core.exe" 0 cleanup_done
    StrCmp $KeepSettings "1" cleanup_keep cleanup_all
    cleanup_keep:
      ExecWait '"$INSTDIR\instagram-bridge-core.exe" --uninstall-cleanup --keep-settings' $0
      Goto cleanup_done
    cleanup_all:
      ExecWait '"$INSTDIR\instagram-bridge-core.exe" --uninstall-cleanup' $0
    cleanup_done:

  ; Auto-start values, belt-and-braces (core cleanup removes its own three;
  ; "Instagram Bridge" is the name the shell's autostart plugin uses).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Instagram Bridge"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "InstagramMCPBridgeShell"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "InstagramMCPBridge"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "InstagramMCPBridgeRelay"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current
  ; Shortcuts this installer created (the template removes its own too).
  Delete "$DESKTOP\Instagram Bridge.lnk"
  Delete "$SMPROGRAMS\Instagram Bridge\Instagram Bridge.lnk"
  Delete "$SMPROGRAMS\Instagram Bridge\Uninstall Instagram Bridge.lnk"
  RMDir "$SMPROGRAMS\Instagram Bridge"

  ; Settings + webview data: only when the user did NOT opt to keep
  ; settings. The core cleanup already deleted the settings folder; this
  ; covers a missing/failed sidecar. Identifier dirs are Tauri/WebView2
  ; data for com.pratapsinghabhishek.instagrambridge (see tauri.conf.json).
  StrCmp $KeepSettings "1" postuninstall_done
    RMDir /r "$APPDATA\InstagramPostingBridge"
    RMDir /r "$APPDATA\com.pratapsinghabhishek.instagrambridge"
    RMDir /r "$LOCALAPPDATA\com.pratapsinghabhishek.instagrambridge"
  postuninstall_done:
!macroend
