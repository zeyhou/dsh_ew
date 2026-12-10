Unicode true
RequestExecutionLevel user
SetCompress off

!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"
!ifndef PRODUCT
  !define PRODUCT "具身波形"
!endif
!define INSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

Name "${PRODUCT}"
Caption "${PRODUCT}"
Icon "${PAYLOAD}\app.ico"
UninstallIcon "${PAYLOAD}\app.ico"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\EmbodiedWaveform"
InstallDirRegKey HKCU "${INSTALL_KEY}" "InstallLocation"
ShowInstDetails show
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${PRODUCT} Windows installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Embodied Waveform"
VIAddVersionKey "LegalCopyright" "Embodied Waveform contributors"
Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Install"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${INSTALL_KEY}" "DisplayVersion"
  ${If} $0 != ""
    ${VersionCompare} "$0" "${VERSION}" $1
    ${If} $1 == 1
      SetErrorLevel 3
      Abort "A newer version is already installed."
    ${EndIf}
    ReadRegStr $2 HKCU "${INSTALL_KEY}" "InstallLocation"
    ${If} $INSTDIR != $2
      SetErrorLevel 4
      Abort "Select the existing installation directory for this upgrade."
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR\releases\${VERSION}"
  IfFileExists "$OUTDIR\release.json" installed
  ${IfNot} ${RunningX64}
    SetErrorLevel 5
    Abort "This installer requires Windows x64."
  ${EndIf}
  ClearErrors
  File /oname=payload.tar.gz "${ARCHIVE}"
  IfErrors failed
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\tar.exe" -xzf "$OUTDIR\payload.tar.gz" -C "$OUTDIR"' $3
  ${EnableX64FSRedirection}
  IfErrors failed
  ${If} $3 != 0
    Goto failed
  ${EndIf}
  Delete "$OUTDIR\payload.tar.gz"
  File "${PAYLOAD}\release.json"
  IfErrors failed
installed:
  SetOutPath "$INSTDIR"
  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors failed
  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  CreateShortCut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\releases\${VERSION}\start.cmd" "" "$INSTDIR\releases\${VERSION}\app.ico"
  CreateShortCut "$SMPROGRAMS\${PRODUCT}\检查更新.lnk" "$INSTDIR\releases\${VERSION}\update.cmd" "" "$INSTDIR\releases\${VERSION}\app.ico"
  WriteRegStr HKCU "${INSTALL_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${INSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${INSTALL_KEY}" "Publisher" "Embodied Waveform"
  WriteRegStr HKCU "${INSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${INSTALL_KEY}" "UninstallString" '$\"$INSTDIR\uninstall.exe$\"'
  WriteRegStr HKCU "${INSTALL_KEY}" "DisplayIcon" "$INSTDIR\releases\${VERSION}\app.ico"
  WriteRegDWORD HKCU "${INSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${INSTALL_KEY}" "NoRepair" 1
  IfErrors failed
  Goto complete
failed:
  SetErrorLevel 5
  Abort "The installer could not finish writing the release."
complete:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${INSTALL_KEY}" "InstallLocation"
  ${If} $0 == ""
  ${OrIf} $INSTDIR != $0
    Goto unfailed
  ${EndIf}
  IfFileExists "$INSTDIR\releases\*.*" 0 unregistered
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto unfailed
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\releases") i.r0'
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto unfailed
  ${EndIf}
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\empty"
  ClearErrors
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\robocopy.exe" "$PLUGINSDIR\empty" "$INSTDIR\releases" /E /PURGE /NOCOPY /XJ /SL /R:0 /W:0 /NFL /NDL /NJH /NJS' $2
  ${EnableX64FSRedirection}
  IfErrors unfailed
  ${If} $2 >= 8
    Goto unfailed
  ${EndIf}
  ClearErrors
  RMDir "$INSTDIR\releases"
  IfErrors unfailed
unregistered:
  Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT}\检查更新.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${INSTALL_KEY}"
  Goto uncomplete
unfailed:
  SetErrorLevel 6
  Abort "Close Embodied Waveform and verify the registered installation path before uninstalling."
uncomplete:
SectionEnd
