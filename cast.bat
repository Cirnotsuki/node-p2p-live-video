@echo off
chcp 65001 >nul
title 推流端启动器
rem 用法：放在 lab 目录根，双击运行。需先确认 OBS 已推流（rtmp://127.0.0.1:1935/live/<流名>）。
cd /d "%~dp0"
echo [推流端] 启动 home（切片+同步镜像）与 seeder（做种）...
npm run cast