@echo off
setlocal
cd /d "%~dp0"
title Netease Music Downloader - git push

rem 安全推送：只提交/推送源码与文档，隐私扫描不通过就中止（详见 tools/git-push.js）
rem 用法：推送代码.cmd [--dry-run] [-m "提交说明"] [--remote <仓库地址>]
if exist "%~dp0runtime\node-v24.24.0-win-x64\node.exe" set "PATH=%~dp0runtime\node-v24.24.0-win-x64;%PATH%"
node tools\git-push.js %*
set "CODE=%ERRORLEVEL%"
echo.
if not "%CODE%"=="0" echo 推送脚本退出码 %CODE%：按上面的提示处理后重试。
pause
exit /b %CODE%
