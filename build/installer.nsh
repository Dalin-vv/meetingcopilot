!macro customInstall
  CreateDirectory "$APPDATA\YuheAI\TrialLicense"
  IfFileExists "$APPDATA\YuheAI\TrialLicense\install.ini" trial_install_done 0

  ; The bundled minimal NSIS has no GetTime instruction. Creating this file is
  ; itself the installer-side timestamp: Electron reads its Windows creation
  ; time (birthtimeMs) and then persists that exact epoch into the same file.
  WriteINIStr "$APPDATA\YuheAI\TrialLicense\install.ini" "Trial" "schemaVersion" "2"
  WriteINIStr "$APPDATA\YuheAI\TrialLicense\install.ini" "Trial" "source" "fileCreationTime"
  SetFileAttributes "$APPDATA\YuheAI\TrialLicense" HIDDEN

trial_install_done:
!macroend
