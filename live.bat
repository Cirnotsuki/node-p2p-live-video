@echo off
setlocal
pushd "%~dp0"
title livejs live

rem ============================================================
rem  live.bat : double-click starts server (3000), then tracker (8100)
rem  optional args:  live.bat server | tracker | check
rem  server   : chat / sync / mirror http api
rem  tracker  : local wt-tracker-lite (websocket, same protocol as cloud 8100)
rem  note: old `npm run live` (server && tracker) blocks, tracker never starts
rem  ascii only on purpose: keeps cmd codepage issues out of the way
rem ============================================================

where node >nul 2>nul
if errorlevel 1 (
    echo [x] node.exe not found. Run "nvm use ^<version^>" first, then retry.
    pause
    goto bye
)

if /i "%~1"=="server"  goto only_server
if /i "%~1"=="tracker" goto only_tracker
if /i "%~1"=="check"   goto do_check

echo [1/2] start server : HTTP 3000 (chat / sync / mirror)
start "livejs-server" /D "%~dp0." cmd /k npm run server
echo       waiting 2s before tracker ...
timeout /t 2 >nul 2>nul
echo [2/2] start tracker: WS 8100 (wt-tracker-lite)
start "livejs-tracker" /D "%~dp0." cmd /k npm run tracker
echo.
echo done. two windows opened; close a window to stop that service.
echo       if cast.bat should use this tracker, set seeder.trackerUrl
echo       and web p2p announceTrackers to ws://127.0.0.1:8100
timeout /t 3 >nul 2>nul
goto bye

:only_server
echo start server (http 3000 only) ...
start "livejs-server" /D "%~dp0." cmd /k npm run server
timeout /t 2 >nul 2>nul
goto bye

:only_tracker
echo start tracker (ws 8100 only) ...
start "livejs-tracker" /D "%~dp0." cmd /k npm run tracker
timeout /t 2 >nul 2>nul
goto bye

:do_check
echo [check] cwd: %CD%
node -v
call npm -v
if exist "server\index.js" (echo [ok] server\index.js) else (echo [x] server\index.js missing)
if exist "tools\wt-tracker-lite.js" (echo [ok] tools\wt-tracker-lite.js) else (echo [x] tools\wt-tracker-lite.js missing)
if exist "config.js" (echo [ok] config.js) else (echo [x] config.js missing)
echo.
echo note: server uses config.server.port, tracker uses config.tracker.port.
pause
goto bye

:bye
popd
endlocal