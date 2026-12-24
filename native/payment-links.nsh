; Advertise the installed edition in Default Apps. Do not replace the
; user's existing associations for Bitcoin or Lightning.
!macro ARKET_TRADE_HANDLER CLASS
  WriteRegStr SHCTX "Software\Classes\${CLASS}" "" "URL:${PRODUCTNAME} trade"
  WriteRegStr SHCTX "Software\Classes\${CLASS}" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\${CLASS}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\${CLASS}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro ARKET_TRADE_HANDLER "${BUNDLEID}.Trade"
  ; Make the custom scheme available immediately without replacing another edition.
  ReadRegStr $0 SHCTX "Software\Classes\arket-trade\shell\open\command" ""
  ${If} $0 == ""
    ClearErrors
    !insertmacro ARKET_TRADE_HANDLER "arket-trade"
  ${EndIf}
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment" "" "URL:${PRODUCTNAME} payment request"
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities" "ApplicationDescription" "Open a trade or review a Bitcoin, Lightning or Ark payment request in ${PRODUCTNAME}."
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "bitcoin" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "lightning" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "ark" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "arket-trade" "${BUNDLEID}.Trade"
  WriteRegStr SHCTX "Software\RegisteredApplications" "${BUNDLEID}" "Software\${BUNDLEID}\Capabilities"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ReadRegStr $0 SHCTX "Software\Classes\arket-trade\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegKey SHCTX "Software\Classes\arket-trade"
  ${EndIf}
  ReadRegStr $0 SHCTX "Software\Classes\${BUNDLEID}.Trade\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegKey SHCTX "Software\Classes\${BUNDLEID}.Trade"
  ${EndIf}
  ReadRegStr $0 SHCTX "Software\Classes\${BUNDLEID}.Payment\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegValue SHCTX "Software\RegisteredApplications" "${BUNDLEID}"
    DeleteRegKey SHCTX "Software\${BUNDLEID}\Capabilities"
    DeleteRegKey /ifempty SHCTX "Software\${BUNDLEID}"
    DeleteRegKey SHCTX "Software\Classes\${BUNDLEID}.Payment"
  ${EndIf}
!macroend
