@echo off
chcp 65001 >nul
title 服务端启动器
rem 用法：放在云端工作区根（C:\www-p2p-live），双击运行。需确认 config.js 已合并（tracker/seeder 段）。
cd /d "%~dp0"
echo [服务端] 启动 server（3000：聊天/同步/镜像）与 tracker（8100：P2P 信令）...
npm run live