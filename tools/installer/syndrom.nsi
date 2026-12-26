; The installer of Syndrom for Windows. tools/installer.ts builds it and passes VERSION, SIZE_KB, OUT and FILES: a folder
; with install.nsh and uninstall.nsh, the lists of what goes in and what comes out.
;   setup.exe /S [/NOPATH] [/D=C:\folder]     without questions; /D goes last and takes no quotes
Unicode true
ManifestDPIAware true
ManifestSupportedOS Win10
RequestExecutionLevel user
; TEST_KEY: a build for tools/installer/setup-test.ts, which keeps out of the real PATH and of the list of programs.
!ifdef TEST_KEY
  SetCompress off
  !define PRODUCT_KEY "${TEST_KEY}\Product"
  !define SYNDROM_ENVIRONMENT "${TEST_KEY}"
  !define SYNDROM_CLASSES "${TEST_KEY}\Classes"
!else
  SetCompressor /SOLID lzma
  SetCompressorDictSize 64
!endif
XPStyle on

!ifndef PRODUCT_KEY
  !define PRODUCT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Syndrom"
!endif
!define SITE "https://syndrom.aperturesyndicate.com"

Name "Syndrom ${VERSION}"
Caption "Syndrom ${VERSION} Setup"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\Syndrom"
InstallDirRegKey HKCU "${PRODUCT_KEY}" "InstallLocation"
BrandingText " "
SetFont "Segoe UI" 9

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Syndrom"
VIAddVersionKey "CompanyName" "APERTURESyndicate"
VIAddVersionKey "LegalCopyright" "(c) 2026 APERTURESyndicate, MIT License"
VIAddVersionKey "FileDescription" "Syndrom ${VERSION} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!define MUI_ICON "syndrom.ico"
!define MUI_UNICON "syndrom.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEFINISHPAGE_BITMAP "side.bmp"

!include MUI2.nsh
!include LogicLib.nsh
!include WinVer.nsh
!include x64.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include path.nsh
!include types.nsh

Var Banner
Var BannerImage
Var TitleFont
Var PathBox
Var IsPathWanted
Var IsCustom

Page custom ShowStart LeaveStart
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipFolder
!define MUI_DIRECTORYPAGE_TEXT_TOP "Setup puts the compiler, the standard library and LLVM into this folder. They are installed for you only, so no administrator is needed."
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "Syndrom ${VERSION} is installed"
!define MUI_FINISHPAGE_TEXT "Open a new terminal and try it:$\r$\n$\r$\n    synd --version$\r$\n$\r$\nTerminals that were open before do not know the command yet."
!define MUI_FINISHPAGE_LINK "Write your first program"
!define MUI_FINISHPAGE_LINK_LOCATION "${SITE}/guide/first-program/"
!define MUI_FINISHPAGE_LINK_COLOR 7C2FF2
!define MUI_FINISHPAGE_NOREBOOTSUPPORT
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowFinish
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!insertmacro SyndromPath ""
!insertmacro SyndromPath "un."

Function .onInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "Syndrom needs Windows 10 or newer." /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Syndrom needs a 64-bit Windows." /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}
  StrCpy $IsCustom 0
  StrCpy $IsPathWanted 1
  ; Who refused PATH once is not asked to refuse it with every update.
  ClearErrors
  ReadRegDWORD $0 HKCU "${PRODUCT_KEY}" "AddedToPath"
  ${IfNot} ${Errors}
    StrCpy $IsPathWanted $0
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/NOPATH" $1
  ${IfNot} ${Errors}
    StrCpy $IsPathWanted 0
  ${EndIf}
  ClearErrors
FunctionEnd

; Puts side.bmp, 620x942, into the control on the stack: as high as the control, and what is too wide is cut at both sides
; (SS_CENTERIMAGE, 0x200). Stretched to the control, the sign would be round at one scale of the screen only.
Function FitBanner
  Exch $0
  Push $1
  Push $2
  ${NSD_AddStyle} $0 0x200
  System::Call '*(i, i, i, i) p .r1'
  System::Call 'user32::GetClientRect(p r0, p r1)'
  System::Call '*$1(i, i, i, i .r2)'
  System::Free $1
  IntOp $1 $2 * 620
  IntOp $1 $1 / 942
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\side.bmp", i ${IMAGE_BITMAP}, i r1, i r2, i ${LR_LOADFROMFILE}) p .r1'
  SendMessage $0 ${STM_SETIMAGE} ${IMAGE_BITMAP} $1
  StrCpy $BannerImage $1
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function ShowFinish
  Push $mui.FinishPage.Image
  Call FitBanner
  ${If} $IsPathWanted = 0
    ${NSD_SetText} $mui.FinishPage.Text "It is not on PATH, as you asked. Start it by its full name:$\r$\n$\r$\n$INSTDIR\synd.exe --version"
  ${EndIf}
FunctionEnd

; The first page: one click installs, the other asks for a folder.
Function ShowStart
  nsDialogs::Create 1044
  Pop $0
  SetCtlColors $0 "" FFFFFF

  ${NSD_CreateBitmap} 0 0 109u 193u ""
  Pop $Banner
  InitPluginsDir
  File "/oname=$PLUGINSDIR\side.bmp" "side.bmp"
  Push $Banner
  Call FitBanner

  CreateFont $TitleFont "Segoe UI Semibold" 15 600
  ${NSD_CreateLabel} 122u 12u 195u 20u "Install Syndrom ${VERSION}"
  Pop $0
  SendMessage $0 ${WM_SETFONT} $TitleFont 0
  SetCtlColors $0 "1D1050" FFFFFF

  ${NSD_CreateLabel} 122u 36u 195u 18u "The compiler, the standard library and the parts of LLVM they need. Nothing else has to be installed."
  Pop $0
  SetCtlColors $0 "4A4560" FFFFFF

  ; BS_COMMANDLINK is 0x0E; the note under its title is set by BCM_SETNOTE, 0x1609.
  nsDialogs::CreateControl BUTTON 0x5001000E 0 118u 64u 204u 34u "Install now"
  Pop $0
  SetCtlColors $0 "" FFFFFF
  SendMessage $0 0x1609 0 "STR:$INSTDIR"
  ${NSD_OnClick} $0 InstallNow
  ${NSD_SetFocus} $0

  nsDialogs::CreateControl BUTTON 0x5001000E 0 118u 102u 204u 34u "Choose a folder"
  Pop $0
  SetCtlColors $0 "" FFFFFF
  SendMessage $0 0x1609 0 "STR:Install to a place of your own"
  ${NSD_OnClick} $0 InstallCustom

  ${NSD_CreateCheckbox} 122u 152u 195u 12u "Add &synd to PATH, so every terminal finds it"
  Pop $PathBox
  SetCtlColors $PathBox "1D1050" FFFFFF
  ${NSD_SetState} $PathBox $IsPathWanted

  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  nsDialogs::Show
  ${NSD_FreeImage} $BannerImage
FunctionEnd

Function InstallNow
  Pop $0
  StrCpy $IsCustom 0
  SendMessage $HWNDPARENT 0x408 1 0
FunctionEnd

Function InstallCustom
  Pop $0
  StrCpy $IsCustom 1
  SendMessage $HWNDPARENT 0x408 1 0
FunctionEnd

Function LeaveStart
  ${NSD_GetState} $PathBox $IsPathWanted
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_SHOW}
FunctionEnd

Function SkipFolder
  ${If} $IsCustom = 0
    Abort
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_SHOW}
FunctionEnd

; The linkers of LLVM are one program that looks at its own name: one file on the disk under four names.
!macro Linker name
  System::Call 'kernel32::CreateHardLinkW(w "$INSTDIR\llvm\${name}.exe", w "$INSTDIR\llvm\lld.exe", p 0) i .r0'
  ${If} $0 = 0
    CopyFiles /SILENT "$INSTDIR\llvm\lld.exe" "$INSTDIR\llvm\${name}.exe"
  ${EndIf}
!macroend

Section
  ; The version that is there takes its own files out: only it knows them all. /KEEP leaves PATH as it is, and `_?=` makes
  ; this program wait for the end. If `synd` is at work, it stops before anything is touched.
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
    ExecWait '"$INSTDIR\uninstall.exe" /S /KEEP _?=$INSTDIR' $0
    ${If} $0 <> 0
      MessageBox MB_ICONSTOP "synd.exe is running. Close the terminals and editors that use it and start Setup again." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}

  ClearErrors
  !include "${FILES}\install.nsh"
  SetOutPath "$INSTDIR\icons"
  File "synd-file.ico"
  File "synx-file.ico"
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP "Not every file could be written to $INSTDIR." /SD IDOK
    SetErrorLevel 4
    Quit
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\llvm\lld.exe"
    !insertmacro Linker "lld-link"
    !insertmacro Linker "ld.lld"
    !insertmacro Linker "ld64.lld"
    !insertmacro Linker "wasm-ld"
  ${EndIf}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayName" "Syndrom"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${PRODUCT_KEY}" "Publisher" "APERTURESyndicate"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayIcon" "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${PRODUCT_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${PRODUCT_KEY}" "URLInfoAbout" "${SITE}"
  WriteRegStr HKCU "${PRODUCT_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${PRODUCT_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "AddedToPath" $IsPathWanted

  !insertmacro AddFileTypes

  Push "$INSTDIR"
  ${If} $IsPathWanted = 1
    Push "add"
  ${Else}
    Push "remove"
  ${EndIf}
  Call ChangePath
  Pop $0
  ${If} $0 != ""
    DetailPrint "PATH was not changed: $0"
    MessageBox MB_ICONEXCLAMATION "Syndrom is installed, but PATH was not changed: $0.$\r$\nAdd this folder to it yourself:$\r$\n$INSTDIR" /SD IDOK
  ${EndIf}
SectionEnd

; Takes out the files that this version brought, one by one, and the folders that are empty after that. Files that
; somebody put there themselves stay.
Section "Uninstall"
  ClearErrors
  Delete "$INSTDIR\synd.exe"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP "synd.exe is running. Close the terminals and editors that use it and try again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !include "${FILES}\uninstall.nsh"
  Delete "$INSTDIR\icons\synd-file.ico"
  Delete "$INSTDIR\icons\synx-file.ico"
  RMDir "$INSTDIR\icons"

  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/KEEP" $1
  ${If} ${Errors}
    Push "$INSTDIR"
    Push "remove"
    Call un.ChangePath
    Pop $0
    !insertmacro RemoveFileTypes
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"
    DeleteRegKey HKCU "${PRODUCT_KEY}"
  ${EndIf}
  SetErrorLevel 0
SectionEnd

!ifdef SIGN
  !finalize '${SIGN} "%1"' = 0
  !uninstfinalize '${SIGN} "%1"' = 0
!endif
