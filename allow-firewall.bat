@echo off
setlocal
title allow firewall for node-p2p-live-video

set "PS1=%~dp0tools\fix-seeder-firewall.ps1"
if not exist "%PS1%" (
  echo [x] not found: %PS1%
  echo     keep tools\fix-seeder-firewall.ps1 in this repo.
  pause
  exit /b 1
)

rem ---- self elevate ----
net session >nul 2>&1
if errorlevel 1 (
  echo [i] need administrator rights, elevating ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)

echo [allow-firewall] node.exe inbound UDP + local service TCP ports
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -OpenServicePorts
if errorlevel 1 (
  echo.
  echo [x] FAILED - see messages above
  pause
  exit /b 1
)
echo.
echo done. restart the seeder, then check the log for:
echo   [in-xxxx] ????: connected
pause