@echo off
setlocal
set "PS1=%~dp0fix-seeder-firewall.ps1"
if not exist "%PS1%" (
  echo [x] not found: %PS1%
  echo     put fix-seeder-firewall.ps1 next to this .bat first.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -TestAll
echo.
pause