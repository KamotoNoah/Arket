; Advertise the installed edition in Default Apps. Do not replace the
; user's existing associations for Bitcoin or Lightning.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment" "" "URL:${PRODUCTNAME} payment request"
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\${BUNDLEID}.Payment\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities" "ApplicationDescription" "Review a Bitcoin, Lightning or Ark payment request in ${PRODUCTNAME}."
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "bitcoin" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "lightning" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\${BUNDLEID}\Capabilities\URLAssociations" "ark" "${BUNDLEID}.Payment"
  WriteRegStr SHCTX "Software\RegisteredApplications" "${BUNDLEID}" "Software\${BUNDLEID}\Capabilities"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ReadRegStr $0 SHCTX "Software\Classes\${BUNDLEID}.Payment\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegValue SHCTX "Software\RegisteredApplications" "${BUNDLEID}"
    DeleteRegKey SHCTX "Software\${BUNDLEID}\Capabilities"
    DeleteRegKey /ifempty SHCTX "Software\${BUNDLEID}"
    DeleteRegKey SHCTX "Software\Classes\${BUNDLEID}.Payment"
  ${EndIf}
!macroend
