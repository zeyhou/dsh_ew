Unicode true
RequestExecutionLevel user
SetCompress off
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"

!define APP_ID "com.embodiedwaveform.desktop"
!define APP_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!define START_MENU "具身波形桌面版"
!define EXE "EmbodiedWaveform.exe"
!define UNINSTALL "Uninstall Embodied Waveform Desktop.exe"
Name "具身波形"
Caption "$(CaptionText)"
BrandingText "Embodied Waveform"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\EmbodiedWaveformDesktop"
InstallDirRegKey HKCU "${APP_KEY}" "InstallLocation"
ShowInstDetails hide
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "具身波形桌面版"
VIAddVersionKey "FileDescription" "Embodied Waveform desktop installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Embodied Waveform"
VIAddVersionKey "LegalCopyright" "Embodied Waveform contributors"

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${__FILEDIR__}\wizard.bmp"
!define MUI_WELCOMEPAGE_TITLE "$(WelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(WelcomeText)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_HEADER_TEXT "$(InstallTitle)"
!define MUI_PAGE_HEADER_SUBTEXT "$(InstallText)"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "$(FinishTitle)"
!define MUI_FINISHPAGE_TEXT "$(FinishText)"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "$(OpenText)"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenWorkbench
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

LangString CaptionText ${LANG_SIMPCHINESE} "具身波形安装向导"
LangString WelcomeTitle ${LANG_SIMPCHINESE} "安装具身波形"
LangString WelcomeText ${LANG_SIMPCHINESE} "版本 ${VERSION} · Windows x64$\r$\n$\r$\n在应用窗口内分析波形、运行仿真和生成图像。安装无需联网，工作台数据保存在当前用户的独立目录中。"
LangString InstallTitle ${LANG_SIMPCHINESE} "正在安装桌面工作台"
LangString InstallText ${LANG_SIMPCHINESE} "正在解压应用和本地运行时，可能需要几分钟。"
LangString FinishTitle ${LANG_SIMPCHINESE} "具身波形已安装"
LangString FinishText ${LANG_SIMPCHINESE} "点击「完成」可打开工作台。也可以稍后从开始菜单中的「具身波形桌面版」打开。"
LangString OpenText ${LANG_SIMPCHINESE} "打开具身波形"
LangString InstallError ${LANG_SIMPCHINESE} "安装未完成。请检查目录权限和可用空间后重试。"
LangString OlderError ${LANG_SIMPCHINESE} "此电脑已安装更新版本的具身波形。"
LangString FolderError ${LANG_SIMPCHINESE} "升级时请使用已登记的安装目录。"
LangString UninstallError ${LANG_SIMPCHINESE} "请关闭具身波形桌面版，然后重新运行卸载程序。"

LangString CaptionText ${LANG_ENGLISH} "Embodied Waveform setup"
LangString WelcomeTitle ${LANG_ENGLISH} "Install Embodied Waveform"
LangString WelcomeText ${LANG_ENGLISH} "Version ${VERSION} · Windows x64$\r$\n$\r$\nAnalyze waveforms, run simulations and generate plots in the desktop workbench. Setup works offline and keeps data in a separate folder for this account."
LangString InstallTitle ${LANG_ENGLISH} "Installing the workbench"
LangString InstallText ${LANG_ENGLISH} "Extracting the application and its runtime. This can take a few minutes."
LangString FinishTitle ${LANG_ENGLISH} "Installation complete"
LangString FinishText ${LANG_ENGLISH} "Select Finish to open the workbench. You can also open it later from the Start menu."
LangString OpenText ${LANG_ENGLISH} "Open Embodied Waveform"
LangString InstallError ${LANG_ENGLISH} "Installation did not complete. Check the destination permissions and available space, then try again."
LangString OlderError ${LANG_ENGLISH} "A newer version of Embodied Waveform is already installed."
LangString FolderError ${LANG_ENGLISH} "Use the registered installation directory to upgrade."
LangString UninstallError ${LANG_ENGLISH} "Close the Embodied Waveform desktop program and retry uninstallation."

Function OpenWorkbench
  Exec '"$INSTDIR\desktop-releases\${VERSION}\${EXE}"'
FunctionEnd

Section "Install"
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    SetErrorLevel 5
    Abort "Windows x64 is required."
  ${EndIf}
  ReadRegStr $0 HKCU "${APP_KEY}" "DisplayVersion"
  ${If} $0 != ""
    ${VersionCompare} "$0" "${VERSION}" $1
    ${If} $1 == 1
      SetErrorLevel 3
      Abort "$(OlderError)"
    ${EndIf}
    ReadRegStr $2 HKCU "${APP_KEY}" "InstallLocation"
    ${If} $INSTDIR != $2
      SetErrorLevel 4
      Abort "$(FolderError)"
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR\desktop-releases\${VERSION}"
  IfFileExists "$OUTDIR\.complete" installed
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
  FileOpen $0 "$OUTDIR\.complete" w
  IfErrors failed
  FileClose $0
installed:
  SetOutPath "$INSTDIR"
  ClearErrors
  WriteUninstaller "$INSTDIR\${UNINSTALL}"
  CreateDirectory "$SMPROGRAMS\${START_MENU}"
  CreateShortCut "$SMPROGRAMS\${START_MENU}\具身波形.lnk" "$INSTDIR\desktop-releases\${VERSION}\${EXE}" "" "$INSTDIR\desktop-releases\${VERSION}\resources\app\app.ico"
  WriteRegStr HKCU "${APP_KEY}" "DisplayName" "具身波形桌面版"
  WriteRegStr HKCU "${APP_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${APP_KEY}" "Publisher" "Embodied Waveform"
  WriteRegStr HKCU "${APP_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APP_KEY}" "UninstallString" '$\"$INSTDIR\${UNINSTALL}$\"'
  WriteRegStr HKCU "${APP_KEY}" "DisplayIcon" "$INSTDIR\desktop-releases\${VERSION}\resources\app\app.ico"
  WriteRegDWORD HKCU "${APP_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${APP_KEY}" "NoRepair" 1
  IfErrors failed
  Goto complete
failed:
  SetErrorLevel 5
  Abort "$(InstallError)"
complete:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${APP_KEY}" "InstallLocation"
  ${If} $0 == ""
  ${OrIf} $INSTDIR != $0
    Goto unfailed
  ${EndIf}
  IfFileExists "$INSTDIR\desktop-releases\*.*" 0 unregistered
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto unfailed
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\desktop-releases") i.r0'
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto unfailed
  ${EndIf}
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\empty"
  ClearErrors
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\robocopy.exe" "$PLUGINSDIR\empty" "$INSTDIR\desktop-releases" /E /PURGE /NOCOPY /XJ /SL /R:0 /W:0 /NFL /NDL /NJH /NJS' $2
  ${EnableX64FSRedirection}
  IfErrors unfailed
  ${If} $2 >= 8
    Goto unfailed
  ${EndIf}
  ClearErrors
  RMDir "$INSTDIR\desktop-releases"
  IfErrors unfailed
unregistered:
  Delete "$SMPROGRAMS\${START_MENU}\具身波形.lnk"
  RMDir "$SMPROGRAMS\${START_MENU}"
  Delete "$INSTDIR\${UNINSTALL}"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${APP_KEY}"
  Goto uncomplete
unfailed:
  SetErrorLevel 6
  Abort "$(UninstallError)"
uncomplete:
SectionEnd
