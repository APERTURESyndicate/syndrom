; Changes the PATH of a key made for the test: path-test.exe /ROOT=... add|remove
Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "${OUT}"
!include LogicLib.nsh
!include FileFunc.nsh
!define SYNDROM_ENVIRONMENT "Software\SyndromInstallerTest"
!include path.nsh
!insertmacro SyndromPath ""
Section
  ${GetParameters} $0
  ${GetOptions} $0 "/FOLDER=" $1
  ${GetOptions} $0 "/DO=" $2
  Push $1
  Push $2
  Call ChangePath
  Pop $3
  ${If} $3 != ""
    SetErrorLevel 1
  ${EndIf}
SectionEnd
