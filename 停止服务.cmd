@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Stop Netease Music Downloader

set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"

rem 停掉历史默认端口 5273、裸跑 server.js 的 8088，以及配置里当前的 appPort
set "PORTS=5273 8088"
for /f "usebackq delims=" %%P in (`node -e "try{var p=Number(require('./data/config.json').appPort)||0;if(p>0)process.stdout.write(String(p))}catch(e){}"`) do set "EXTRA_PORT=%%P"
if defined EXTRA_PORT set "PORTS=%PORTS% %EXTRA_PORT%"
if not "%~1"=="" set "PORTS=%~1"

echo.
echo   ================================================
echo    Stop Netease Music Downloader
echo   ================================================
echo    端口: %PORTS%
echo.

set "found=0"

rem 1) 按端口停：先确认是本程序，再关
for %%P in (%PORTS%) do call :stopPort %%P

rem 2) 清残留：命令行里带本项目路径的 node 进程
call :cleanLeftovers

rem 3) 顺手收掉 Rust 版残留
call :stopRust

rem 4) 收掉本机出声的 ffplay 残留（试听/播放走的本地后端）
call :stopFfplay

echo.
if "!found!"=="1" (
    echo   [DONE] 下载器已停止。
) else (
    echo   [INFO] 没发现需要停止的进程。
)
echo.
echo   不会动 UnblockNeteaseMusic 的 52100 / 8080 / 8081，也不碰其它程序。
echo.
echo   下次启动：
echo     npm start               = 启动CLI版.cmd，带日志面板，5273
echo     node server.js          只起 HTTP，8088
echo.
pause
exit /b 0


rem ===============================================================
rem --- :stopPort  参数=端口：找监听 PID → /api/health 确认是本下载器 → 结束 ---
rem 确认失败时先问一句，避免误杀恰好占用该端口的其它程序
:stopPort
rem ===============================================================
set "PORT=%~1"
set "PIDS="
for /f "tokens=5" %%I in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":%PORT%"') do (
    if not "%%I"=="0" set "PIDS=!PIDS! %%I"
)

if "!PIDS!"=="" (
    echo   [--] 端口 %PORT% 没有在监听，跳过。
    goto :eof
)

node -e "const h=require('http');const q=h.get('http://127.0.0.1:%PORT%/api/health',{timeout:3000},s=>{let b='';s.on('data',d=>b+=d);s.on('end',()=>process.exit(b.indexOf('\"ok\"')>-1?0:1));});q.on('error',()=>process.exit(1));q.on('timeout',()=>{q.destroy();process.exit(1);});" >nul 2>nul

if errorlevel 1 (
    echo   [!] 端口 %PORT% 有监听，但 /api/health 不像本程序：
    echo       占用进程 PID:!PIDS!
    set "ANS="
    set /p "ANS=       仍然结束它吗？[y/N] "
    if /i "!ANS!"=="y" (
        for %%I in (!PIDS!) do call :killOne %%I "端口 %PORT%"
    ) else (
        echo       已保留 %PORT% 不动。
    )
    goto :eof
)

for %%I in (!PIDS!) do call :killOne %%I "端口 %PORT%"
goto :eof


rem ===============================================================
rem --- :killOne  参数=PID 与原因 ---
:killOne
rem ===============================================================
echo   [OK] 结束进程 PID %~1 原因 %~2 ...
taskkill /PID %~1 /F >nul 2>nul
if not errorlevel 1 set "found=1"
goto :eof


rem ===============================================================
:cleanLeftovers
rem 清理那些没监听端口、但进程还在的 node（按命令行匹配）
rem 规则：命令行里带本项目根目录，或相对启动的 server.js / cli\index.js
rem ===============================================================
set "LEFTOVER="
for /f "tokens=1" %%I in ('powershell -NoProfile -Command "$r='%ROOT%'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($r) -or $_.CommandLine -match 'server\.js\s*$' -or $_.CommandLine -match 'cli[\\/]index\.js\s*$' } | ForEach-Object { $_.ProcessId }" 2^>nul') do (
    set "LEFTOVER=!LEFTOVER! %%I"
)
if "!LEFTOVER!"=="" (
    echo   [--] 没有残留的 node 进程。
    goto :eof
)
for %%I in (!LEFTOVER!) do call :killOne %%I "残留进程"
goto :eof


rem ===============================================================
:stopRust
rem ===============================================================
tasklist /fi "imagename eq netease-dl-rs.exe" 2>nul | find /i "netease-dl-rs.exe" >nul
if errorlevel 1 (
    echo   [--] Rust 版没有在运行，跳过。
    goto :eof
)
echo   [OK] 结束 Rust 版残留 netease-dl-rs.exe ...
taskkill /IM netease-dl-rs.exe /F >nul 2>nul
if not errorlevel 1 set "found=1"
goto :eof


rem ===============================================================
:stopFfplay
rem 收掉本项目试听/播放用的 ffplay 进程（lib/player.js spawn 的）。
rem 只杀命令行同时带 -nodisp 与 -autoexit 的 ffplay——这是本项目独有的
rem 标志性参数组合，用户自己开的 ffplay 不会带，避免误杀。
rem ===============================================================
set "FFPLAY_PIDS="
for /f "tokens=1" %%I in ('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='ffplay.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('-nodisp') -and $_.CommandLine.Contains('-autoexit') } | ForEach-Object { $_.ProcessId }" 2^>nul') do (
    set "FFPLAY_PIDS=!FFPLAY_PIDS! %%I"
)
if "!FFPLAY_PIDS!"=="" (
    echo   [--] 没有残留的 ffplay 进程。
    goto :eof
)
for %%I in (!FFPLAY_PIDS!) do call :killOne %%I "ffplay 出声进程"
goto :eof
