@echo off
setlocal
chcp 437 >nul 2>nul

set "SRC=%~dp0amll-dynamic-cover.js"
set "DST=%APPDATA%\net.stevexmh.amllplayer\extensions"

echo.
echo   AMLL Dynamic Cover - installer
echo   ------------------------------------------
echo   source : %SRC%
echo   target : %DST%
echo.

if not exist "%SRC%" (
  echo   [FAIL] amll-dynamic-cover.js not found next to this script.
  goto end
)

if not exist "%DST%" mkdir "%DST%" 2>nul

copy /y "%SRC%" "%DST%\" >nul
if errorlevel 1 (
  echo   [FAIL] copy failed. Close AMLL Player and try again.
  goto end
)

echo   [OK] installed.
echo.
echo   Restart AMLL Player, then open Settings and look for "Dynamic Cover".
echo.

:end
echo.
pause
endlocal
