; Al actualizar, la app lanza este instalador y se cierra a la vez. Si se mira mientras se está
; cerrando, Windows niega el acceso y la instalación se cancela («Insufficient permissions to
; close Muiska»). Se espera a que suelte el ejecutable, hasta 20 s; después sigue lo de siempre.
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
  ${OrIf} $PassiveMode = 1
    StrCpy $R8 0
    muiska_wait:
      IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 muiska_free
      ClearErrors
      FileOpen $R9 "$INSTDIR\${MAINBINARYNAME}.exe" a
      IfErrors 0 muiska_close
      IntOp $R8 $R8 + 1
      IntCmp $R8 80 muiska_free
      Sleep 250
      Goto muiska_wait
    muiska_close:
      FileClose $R9
    muiska_free:
    ClearErrors
  ${EndIf}
!macroend
