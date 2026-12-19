@echo off
setlocal
cd /d "%~dp0"
title 歌曲自检 · 标签 / 歌词 / 封面

where node >nul 2>nul
if errorlevel 1 (
  echo [!] 没找到 Node.js，先装一个：https://nodejs.org
  pause
  exit /b 1
)

echo.
echo 选择音乐文件夹，或把文件夹直接拖到这个文件上。
echo 默认只读体检：音频标签（title / artist / album）和随附的 .lrc 对不对得上。
echo 第 2 项修复标签/歌词（改前备份）；第 6 项查封面与完整元数据；第 7 项把错封面写回官方图。
echo.

node tools\song-sync-cli.js %*

set "CODE=%errorlevel%"

echo.
if "%CODE%"=="0" (
  echo [OK] 自检完成。
) else (
  echo [!] 执行失败，退出码 %CODE%
)
echo.
pause
