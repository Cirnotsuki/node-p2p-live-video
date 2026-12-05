@echo off
chcp 65001 >nul
title 服务端启动器
rem 用法：放在云端工作区根（C:\www-p2p-live），双击运行。需确认 config.js 已合并（tracker/seeder 段）。
cd /d "%~dp0"
echo [服务端] 启动 server（3000：聊天/同步/镜像）与 tracker（8100：P2P 信令）...
start "server - 3000" cmd /k "npm run server"
timeout /t 3 /nobreak >nul
start "tracker - 8100" cmd /k "npm run tracker"
echo.
echo 两个服务窗口已启动：
echo   [server - 3000]   聊天 / 分片同步接收 / 镜像静态（动态播放列表）
echo   [tracker - 8100]  WebTorrent 信令中继（P2P 发现）
echo 停止：分别到对应窗口按 Ctrl+C。
echo.
