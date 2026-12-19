@echo off
setlocal
cd /d "%~dp0"
title Music Album Audit

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js not found. Install it first: https://nodejs.org
  pause
  exit /b 1
)

echo.
echo Select a music folder, or drag a folder onto this file.
echo This run also checks file corruption (decode test, report only).
echo.

node tools\album-check.js %*

set "CODE=%errorlevel%"

echo.
if "%CODE%"=="0" (
  echo [OK] report generated.
) else (
  echo [!] failed, exit code %CODE%
)
echo.
pause
