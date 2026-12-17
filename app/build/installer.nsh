; Custom minimal dark UI for the CYD Control installer (NSIS MUI2).

!define MUI_BGCOLOR   "0E1014"
!define MUI_TEXTCOLOR "E6E8EC"

; Per-user install only: skip the install-mode choice page entirely.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; Branded welcome page in the app's style. The sidebar bitmap
; (build/installerSidebar.bmp) supplies the note icon and wordmark.
!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend

!ifndef BUILD_UNINSTALLER
  !define MUI_WELCOMEPAGE_TITLE "CYD Control"
  !define MUI_WELCOMEPAGE_TEXT "Desktop controller for your CYD now-playing display.$\r$\n$\r$\nInstalls for your Windows account only. No administrator rights needed.$\r$\n$\r$\nAlbum art, synced lyrics, and portrait mode over USB.$\r$\n$\r$\nClick Install to continue."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW cydWelcomeShow

  ; Finish page wording (same dark full-window style as the welcome page).
  !define MUI_FINISHPAGE_TITLE "CYD Control is ready"
  !define MUI_FINISHPAGE_TEXT "CYD Control is installed for your account.$\r$\n$\r$\nOpen it from the Desktop or Start menu, then click Connect to link your display."
  !define MUI_FINISHPAGE_RUN_TEXT "Open CYD Control"
  !define MUI_FINISHPAGE_BUTTON "Finish"

  Function cydWelcomeShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 0x000C 0 "STR:Install"
  FunctionEnd

  ; Restyle the NSIS install-progress page to match: dark panel, white bar.
  ; This hook runs right before MUI_PAGE_INSTFILES is declared.
  !macro customPageAfterChangeDir
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW cydInstallShow
  !macroend

  Var cydInnerPage
  Var cydProgress
  Function cydInstallShow
    ; Outer window background (the padding around the inner page)
    SetCtlColors $HWNDPARENT "" "0E1014"

    FindWindow $cydInnerPage "#32770" "" $HWNDPARENT
    StrCmp $cydInnerPage 0 cydInstallDone
    SetCtlColors $cydInnerPage "" "0E1014"

    GetDlgItem $0 $cydInnerPage 1006
    StrCmp $0 0 +2
      SetCtlColors $0 "B8BDC7" "0E1014"

    ; Native progress bar: drop its theme so custom colours apply.
    GetDlgItem $cydProgress $cydInnerPage 1004
    StrCmp $cydProgress 0 cydInstallDone
    System::Call 'uxtheme::SetWindowTheme(p $cydProgress, w "", w "")i'
    SendMessage $cydProgress 0x2001 0 0x0014100E   ; PBM_SETBKCOLOR  (#0E1014)
    SendMessage $cydProgress 0x0409 0 0x00FFFFFF   ; PBM_SETBARCOLOR (white)
    SetCtlColors $cydProgress "" "0E1014"

    cydInstallDone:
    ; Branding text on the dark bottom strip -> soft grey
    GetDlgItem $0 $HWNDPARENT 1256
    StrCmp $0 0 +2
      SetCtlColors $0 "8A8F98" "0E1014"
  FunctionEnd

  ; Finish page: keep the run checkbox, but fix its label (themed checkboxes
  ; ignore custom colours, so draw it without the visual theme).
  !macro customFinishPage
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "cydStartApp"
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW cydFinishShow
    !insertmacro MUI_PAGE_FINISH

    Function cydStartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    Function cydFinishShow
      ${If} $mui.FinishPage.Run != 0
        System::Call 'uxtheme::SetWindowTheme(p $mui.FinishPage.Run, w "", w "")i'
        SetCtlColors $mui.FinishPage.Run "E6E8EC" "0E1014"
      ${EndIf}
    FunctionEnd
  !macroend
!endif

