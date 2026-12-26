; Gives the files of the language their icons in Explorer and opens them in VS Code, or in Notepad without it. What belongs
; to other programs stays: an extension that already has a type keeps it, and "Always use this app" of the user is above all this.
!ifndef SYNDROM_CLASSES
  !define SYNDROM_CLASSES "Software\Classes"
!endif

!macro FileType id title icon
  WriteRegStr HKCU "${SYNDROM_CLASSES}\${id}" "" "${title}"
  WriteRegStr HKCU "${SYNDROM_CLASSES}\${id}\DefaultIcon" "" '"$INSTDIR\icons\${icon}"'
  WriteRegExpandStr HKCU "${SYNDROM_CLASSES}\${id}\shell\open\command" "" '$1'
!macroend

!macro FileExtension id extension
  ; The list "Open with" has it even when the extension belongs to another type.
  WriteRegStr HKCU "${SYNDROM_CLASSES}\${extension}\OpenWithProgids" "${id}" ""
  ReadRegStr $0 HKCU "${SYNDROM_CLASSES}\${extension}" ""
!ifndef TEST_KEY
  ${If} $0 == ""
    ReadRegStr $0 HKCR "${extension}" ""
  ${EndIf}
!endif
  ${If} $0 == ""
  ${OrIf} $0 == "${id}"
    WriteRegStr HKCU "${SYNDROM_CLASSES}\${extension}" "" "${id}"
    WriteRegStr HKCU "${SYNDROM_CLASSES}\${extension}" "PerceivedType" "text"
  ${EndIf}
!macroend

!macro NoFileExtension id extension
  DeleteRegValue HKCU "${SYNDROM_CLASSES}\${extension}\OpenWithProgids" "${id}"
  DeleteRegKey /ifempty HKCU "${SYNDROM_CLASSES}\${extension}\OpenWithProgids"
  ReadRegStr $0 HKCU "${SYNDROM_CLASSES}\${extension}" ""
  ${If} $0 == "${id}"
    DeleteRegValue HKCU "${SYNDROM_CLASSES}\${extension}" ""
    DeleteRegValue HKCU "${SYNDROM_CLASSES}\${extension}" "PerceivedType"
    DeleteRegKey /ifempty HKCU "${SYNDROM_CLASSES}\${extension}"
  ${EndIf}
!macroend

!macro ShowFileTypes
  ; SHCNE_ASSOCCHANGED: Explorer draws the icons anew.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro AddFileTypes
  ; The command of VS Code as its own setup wrote it, if the program is still there.
  ReadRegStr $1 HKCR "Applications\Code.exe\shell\open\command" ""
  ${If} $1 != ""
    StrCpy $2 $1 "" 1
    ${WordFind} $2 '"' "+1" $2
    ${IfNot} ${FileExists} $2
      StrCpy $1 ""
    ${EndIf}
  ${EndIf}
  ${If} $1 == ""
    StrCpy $1 '"%SystemRoot%\System32\notepad.exe" "%1"'
  ${EndIf}
  !insertmacro FileType "Syndrom.Source" "Syndrom Source File" "synd-file.ico"
  !insertmacro FileType "Syndrom.Synx" "SYNX File" "synx-file.ico"
  !insertmacro FileExtension "Syndrom.Source" ".synd"
  !insertmacro FileExtension "Syndrom.Synx" ".synx"
  !insertmacro FileExtension "Syndrom.Synx" ".synxl"
  !insertmacro ShowFileTypes
!macroend

; The types may point at another copy of Syndrom, the one from Apeiron: those stay.
!macro RemoveFileTypes
  ReadRegStr $0 HKCU "${SYNDROM_CLASSES}\Syndrom.Source\DefaultIcon" ""
  ${If} $0 == '"$INSTDIR\icons\synd-file.ico"'
    !insertmacro NoFileExtension "Syndrom.Source" ".synd"
    !insertmacro NoFileExtension "Syndrom.Synx" ".synx"
    !insertmacro NoFileExtension "Syndrom.Synx" ".synxl"
    DeleteRegKey HKCU "${SYNDROM_CLASSES}\Syndrom.Source"
    DeleteRegKey HKCU "${SYNDROM_CLASSES}\Syndrom.Synx"
    !insertmacro ShowFileTypes
  ${EndIf}
!macroend
