@echo off
chcp 65001 >nul
title 推流端启动器
rem 用法：放在 lab 目录根，双击运行。需先确认 OBS 已推流（rtmp://127.0.0.1:1935/live/<流名>）。
cd /d "%~dp0"
echo [推流端] 启动 home（切片+同步镜像）与 seeder（做种）...
start "home - 切片+同步镜像" cmd /k "npm run home"
timeout /t 3 /nobreak >nul
start "seeder - 做种" cmd /k "npm run seeder"
echo.
echo 两个服务窗口已启动：
echo   [home - 切片+同步镜像]  切片 + 同步上云
echo   [seeder - 做种]         连 tracker 应答 offer 并供片（需云端 tracker 已启动）
echo 停止：分别到对应窗口按 Ctrl+C。
echo.
