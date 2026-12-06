@echo off
setlocal
pushd "%~dp0"
title livejs cast

rem ============================================================
rem  cast.bat : double-click starts home (origin), then seeder
rem  optional args:  cast.bat home | seeder | check
rem  both read lab\config.js -- restart both windows after editing it
rem  note: old `npm run cast` (home && seeder) blocks, seeder never starts
rem  ascii only on purpose: keeps cmd codepage issues out of the way
rem ============================================================

where node >nul 2>nul
if errorlevel 1 (
    echo [x] node.exe not found. Run "nvm use ^<version^>" first, then retry.
    pause
    goto bye
)

if /i "%~1"=="home"   goto only_home
if /i "%~1"=="seeder" goto only_seeder
if /i "%~1"=="check"  goto do_check

echo [1/2] start home  : OBS rtmp://127.0.0.1:1935/live , HTTP 8000
start "livejs-home" /D "%~dp0." cmd /k npm run home
echo       waiting 3s before seeder (port/cpu warm-up) ...
timeout /t 3 >nul 2>nul
echo [2/2] start seeder: tracker + serve segments
start "livejs-seeder" /D "%~dp0." cmd /k npm run seeder
echo.
echo done. two windows opened; close a window to stop that service.
echo       seeder log: seeder\logs\seeder-YYYYMMDD.log
timeout /t 3 >nul 2>nul
goto bye

:only_home
echo start home (origin only) ...
start "livejs-home" /D "%~dp0." cmd /k npm run home
timeout /t 2 >nul 2>nul
goto bye

:only_seeder
echo start seeder (seeder only) ...
start "livejs-seeder" /D "%~dp0." cmd /k npm run seeder
timeout /t 2 >nul 2>nul
goto bye

:do_check
echo [check] cwd: %CD%
node -v
call npm -v
if exist "home\index.js"   (echo [ok] home\index.js)   else (echo [x] home\index.js missing)
if exist "seeder\index.js" (echo [ok] seeder\index.js) else (echo [x] seeder\index.js missing)
if exist "config.js"       (echo [ok] config.js)       else (echo [x] config.js missing)
echo.
echo note: home and seeder only read lab\config.js; restart both after edits.
pause
goto bye

:bye
popd
endlocal