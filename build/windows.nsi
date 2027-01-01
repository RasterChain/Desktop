Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
Name "RasterChain Desktop"
OutFile "RasterChain-Desktop-Setup-1.0.2-x64.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\RasterChain"
SetCompressor /SOLID zlib
!define MUI_ICON "mark.ico"
!define MUI_UNICON "mark.ico"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\RasterChainDesktop"

Function .onInit
  ; A normal interactive launch needs no argument. The updater passes the
  ; main Electron process ID and exits only once its child has shut down.
  IfSilent invalid
  ${GetParameters} $0
  StrCmp $0 "" ready
  StrCpy $1 $0 9
  StrCmp $1 "/WAITPID=" 0 invalid
  StrCpy $1 $0 "" 9
  ; Round-trip the unsigned DWORD to reject overflow, zero, signs, extra
  ; switches and any input other than a single canonical decimal PID.
  IntFmt $2 "%u" $1
  StrCmp $2 "0" invalid
  StrCmp $2 $1 0 invalid

  ; SYNCHRONIZE only. ERROR_INVALID_PARAMETER for a nonzero PID means
  ; the process already exited before the installer obtained its handle.
  System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p.r2 ?e'
  Pop $3
  StrCmp $2 "0" 0 waitForExit
  StrCmp $3 "87" ready failed
waitForExit:
  System::Call 'kernel32::WaitForSingleObject(p r2, i 120000) i.r3'
  System::Call 'kernel32::CloseHandle(p r2)'
  StrCmp $3 "0" ready failed
invalid:
  MessageBox MB_OK|MB_ICONSTOP "Start RasterChain Setup interactively without extra options." /SD IDOK
  SetErrorLevel 2
  Abort
failed:
  MessageBox MB_OK|MB_ICONSTOP "Setup could not confirm that RasterChain closed. Close the app and run Setup again. No files were replaced."
  SetErrorLevel 3
  Abort
ready:
FunctionEnd

Section "RasterChain" SEC_APP
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "windows\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\RasterChain.lnk" "$INSTDIR\RasterChain.exe"
  CreateShortcut "$DESKTOP\RasterChain.lnk" "$INSTDIR\RasterChain.exe"
  WriteRegStr HKCU "${APPKEY}" "DisplayName" "RasterChain Desktop"
  WriteRegStr HKCU "${APPKEY}" "DisplayVersion" "1.0.2"
  WriteRegStr HKCU "${APPKEY}" "Publisher" "RasterChain"
  WriteRegStr HKCU "${APPKEY}" "DisplayIcon" "$INSTDIR\RasterChain.exe"
  WriteRegStr HKCU "${APPKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${APPKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${APPKEY}" "NoRepair" 1
  ClearErrors
  FileOpen $0 "$INSTDIR\desktop-installed.txt" w
  IfErrors markerFailed
  FileWrite $0 "nsis"
  FileClose $0
  IfErrors markerFailed markerDone
markerFailed:
  Abort "Unable to write the installation marker. Run Setup again."
markerDone:
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\RasterChain.lnk"
  Delete "$DESKTOP\RasterChain.lnk"
  !include "uninstall.nsh"
  Delete "$INSTDIR\desktop-installed.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${APPKEY}"
SectionEnd
