; Adds a folder to the user's PATH and takes it out again.
; NSIS strings hold 1024 characters and PATH is often longer: read into a string it would come back cut. So the value
; stays in memory of its own, and Windows functions compare and copy its parts there. Every part that is not ours is
; written back exactly as it was.
!ifndef SYNDROM_ENVIRONMENT
  !define SYNDROM_ENVIRONMENT "Environment"
!endif

; Stack: folder, "add" or "remove" (the top). Answers "" or what went wrong.
!macro SyndromPath un
Function ${un}ChangePath
  Exch $1 ; what to do
  Exch
  Exch $0 ; the folder
  Push $2 ; the key
  Push $3 ; the type of the value
  Push $4 ; its size in bytes
  Push $5 ; the old value
  Push $6 ; the new value
  Push $7 ; a part of the old value
  Push $8 ; the end of that part
  Push $9 ; where the new value ends
  Push $R0
  Push $R1 ; the answer
  Push $R2 ; how many parts are kept
  StrCpy $R1 ""
  StrCpy $R2 0
  StrCpy $5 0
  StrCpy $6 0

  ; HKEY_CURRENT_USER; KEY_QUERY_VALUE | KEY_SET_VALUE
  System::Call 'advapi32::RegCreateKeyExW(p 0x80000001, w "${SYNDROM_ENVIRONMENT}", i 0, p 0, i 0, i 3, p 0, *p .r2, p 0) i .R0'
  ${If} $R0 <> 0
    StrCpy $R1 "the key does not open: $R0"
    Goto done
  ${EndIf}
  System::Call 'advapi32::RegQueryValueExW(p r2, w "Path", p 0, *i .r3, p 0, *i .r4) i .R0'
  ${If} $R0 = 2 ; there is no such value yet
    StrCpy $3 2 ; REG_EXPAND_SZ
    StrCpy $4 0
  ${ElseIf} $R0 <> 0
    StrCpy $R1 "PATH does not read: $R0"
    Goto close
  ${ElseIf} $3 <> 1
  ${AndIf} $3 <> 2
    StrCpy $R1 "PATH is not text"
    Goto close
  ${EndIf}

  ; System::Alloc gives zeroes, so both texts end by themselves.
  IntOp $R0 $4 + 4
  System::Alloc $R0
  Pop $5
  StrLen $R0 $0
  IntOp $R0 $R0 * 2
  IntOp $R0 $R0 + $4
  IntOp $R0 $R0 + 8
  System::Alloc $R0
  Pop $6
  ${If} $5 = 0
  ${OrIf} $6 = 0
    StrCpy $R1 "out of memory"
    Goto close
  ${EndIf}
  ${If} $4 > 0
    System::Call 'advapi32::RegQueryValueExW(p r2, w "Path", p 0, p 0, p r5, *i r4r4) i .R0'
    ${If} $R0 <> 0
      StrCpy $R1 "PATH does not read: $R0"
      Goto close
    ${EndIf}
  ${EndIf}

  StrCpy $7 $5
  StrCpy $9 $6
  ${Do}
    System::Call 'shlwapi::StrChrW(p r7, i 59) p .r8' ; the next ";"
    ${If} $8 = 0
      System::Call 'kernel32::lstrlenW(p r7) i .R0'
    ${Else}
      IntOp $R0 $8 - $7
      IntOp $R0 $R0 / 2
    ${EndIf}
    Push $R0
    System::Call 'kernel32::CompareStringOrdinal(p r7, i R0, w r0, i -1, i 1) i .R0'
    ${If} $R0 = 2 ; equal: ours, it is left out
      Pop $R0
    ${Else}
      Pop $R0
      ${If} $R2 > 0
        System::Call 'kernel32::RtlMoveMemory(p r9, w ";", i 2)'
        IntOp $9 $9 + 2
      ${EndIf}
      IntOp $R2 $R2 + 1
      IntOp $R0 $R0 * 2
      System::Call 'kernel32::RtlMoveMemory(p r9, p r7, i R0)'
      IntOp $9 $9 + $R0
    ${EndIf}
    ${If} $8 = 0
      ${Break}
    ${EndIf}
    IntOp $7 $8 + 2
  ${Loop}

  ${If} $1 == "add"
    ${If} $9 <> $6
      IntOp $R0 $9 - 2
      System::Call '*$R0(&w1 .r7)'
      ${If} $7 != ";"
        System::Call 'kernel32::RtlMoveMemory(p r9, w ";", i 2)'
        IntOp $9 $9 + 2
      ${EndIf}
    ${EndIf}
    StrLen $R0 $0
    IntOp $R0 $R0 * 2
    System::Call 'kernel32::RtlMoveMemory(p r9, w r0, i R0)'
    IntOp $9 $9 + $R0
  ${EndIf}

  System::Call 'kernel32::CompareStringOrdinal(p r5, i -1, p r6, i -1, i 0) i .R0'
  ${If} $R0 = 2 ; nothing changed
    Goto close
  ${EndIf}
  IntOp $R0 $9 - $6
  IntOp $R0 $R0 + 2
  System::Call 'advapi32::RegSetValueExW(p r2, w "Path", i 0, i r3, p r6, i R0) i .R0'
  ${If} $R0 <> 0
    StrCpy $R1 "PATH does not write: $R0"
    Goto close
  ${EndIf}
  ; Programs that start from now on see the new value: WM_SETTINGCHANGE to every window, 2 seconds for each at most.
  System::Call 'user32::SendMessageTimeoutW(p 0xffff, i 0x1A, p 0, w "Environment", i 2, i 2000, *p .R0)'

  close:
  System::Call 'advapi32::RegCloseKey(p r2)'
  done:
  ${If} $5 <> 0
    System::Free $5
  ${EndIf}
  ${If} $6 <> 0
    System::Free $6
  ${EndIf}
  StrCpy $0 $R1
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
!macroend
