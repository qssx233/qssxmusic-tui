@echo off
setlocal
cd /d "%~dp0"
title Netease Music Downloader (CLI)

rem 用法：启动CLI版.cmd [端口] [其它 CLI 参数]
rem   启动CLI版.cmd                 → 读 config.appPort（0 = 8088），不自动开浏览器
rem   启动CLI版.cmd 5274            → 临时换端口（不改配置）
rem   启动CLI版.cmd 5273 --open     → 启动后自动开浏览器
rem   启动CLI版.cmd 5273 --no-tui   → 普通命令行模式（无全屏面板）
rem
rem 以前这里写死 5273，会把 WebUI 里改的 appPort 直接盖掉：
rem 配置改成 6667，实际还是监听 5273，AMLL 插件按配置填的 6667 去连自然不通。
rem 现在没传参就跟着配置走，命令行传参仍然是临时覆盖。
rem
rem 优先用项目内便携版 Node：系统装的 v24.15.0 在 Windows 上有已知运行时缺陷
rem （V8 Maglev / libuv 环回 TCP 连接会触发 0xC0000409 静默崩溃，退出码 -1073740791），
rem 便携版 v24.24.0 LTS 已修复（ABI 137 相同，node_modules 无需重装）。
rem 系统 Node 升到 24.19+ 之后这段可以删掉，不影响任何逻辑。
if exist "%~dp0runtime\node-v24.24.0-win-x64\node.exe" set "PATH=%~dp0runtime\node-v24.24.0-win-x64;%PATH%"
set "PORT="
for /f "usebackq delims=" %%P in (`node -e "try{var p=Number(require('./data/config.json').appPort)||0;process.stdout.write(p>0?String(p):'8088')}catch(e){process.stdout.write('8088')}"`) do set "PORT=%%P"
if not defined PORT set "PORT=8088"
set "EXTRA="
set "SYS=%SystemRoot%\System32"

if "%~1"=="" goto argDone
echo %~1|"%SYS%\findstr.exe" /r "^[0-9][0-9]*$" >nul
if errorlevel 1 goto argDone
set "PORT=%~1"
set "EXTRA=%2 %3 %4 %5"
:argDone

echo.
echo   ================================================
echo    Netease Music Downloader  (CLI / 源码启动)
echo   ================================================
echo.

where node >nul 2>nul
if errorlevel 1 goto noNode
if not exist "cli\index.js" goto noEntry

if not exist "data" mkdir "data"
if not exist "output" mkdir "output"

if exist "node_modules\express" goto depsOk
echo   首次运行：正在安装依赖 (npm install)，请稍候...
call npm install
if errorlevel 1 goto depFail
echo.

:depsOk
rem 端口已在监听时，先确认是不是本程序，避免重复起进程
"%SYS%\netstat.exe" -ano | "%SYS%\findstr.exe" ":%PORT% " | "%SYS%\findstr.exe" "LISTENING" >nul
if errorlevel 1 goto launch

echo   端口 %PORT% 已有服务在跑，正在确认是不是本程序...
node -e "const h=require('http');const q=h.get('http://127.0.0.1:%PORT%/api/health',{timeout:3000},s=>process.exit(s.statusCode===200?0:1));q.on('error',()=>process.exit(1));q.on('timeout',()=>{q.destroy();process.exit(1);});"
if errorlevel 1 goto portBusy

echo   是本程序，服务已在运行。
echo   浏览器请手动打开：http://localhost:%PORT%
rem 用 ping 做 2 秒停顿：timeout.exe 在 stdin 被重定向时会直接报错
"%SYS%\ping.exe" -n 3 127.0.0.1 >nul
exit /b 0

:launch
rem 默认不自动开浏览器（需要时加 --open）
rem
rem Node 22+/24+ 会把依赖内部的 url.parse() 调用报成 DEP0169 警告
rem （来自 axios/follow-redirects、NeteaseCloudMusicApi 的 apicache，
rem  不是本项目代码；官方明确说不会为此发 CVE）。通过 NODE_OPTIONS
rem 屏蔽这一条，避免它混进 ERROR 级别日志；其他警告照常显示。
if defined NODE_OPTIONS (
  set "NODE_OPTIONS=%NODE_OPTIONS% --disable-warning=DEP0169"
) else (
  set "NODE_OPTIONS=--disable-warning=DEP0169"
)
rem
rem /restart 的正确姿势：CLI 收尾后以退出码 75 退出，由本脚本在**同一个
rem 控制台窗口**里重新执行 node cli/index.js。以前是 CLI 自己 spawn 一个
rem detached 子进程，旧进程一退出本脚本就走到下面的 pause，用户按任意键
rem 关窗，把新进程一起带走 —— 表现就是 "restart 后按任意键直接退出"。
set "QSSX_RESTART_LOOP=1"
set /a RESTART_COUNT=0

:runCli
node cli\index.js --port=%PORT% %EXTRA%
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="75" goto runDone
set /a RESTART_COUNT+=1
if %RESTART_COUNT% GTR 10 goto restartLoopFail
echo.
echo   正在重新初始化后端（第 %RESTART_COUNT% 次）…
rem 给旧进程一点时间彻底释放端口；ping 比 timeout 更不怕 stdin 被重定向
"%SYS%\ping.exe" -n 2 127.0.0.1 >nul
goto runCli

:restartLoopFail
echo   [ERROR] 后端连续重启超过 10 次，已停止。请检查上面的启动日志。
set "CODE=1"
goto quitEnd

:runDone
set "QSSX_RESTART_LOOP="
echo.
if "%CODE%"=="0" goto quitOk
echo   退出码 %CODE% —— 启动失败时先看上面的 [启动失败] 提示。
goto quitEnd

:quitOk
echo   已退出。

:quitEnd
pause
exit /b 0

:noNode
echo   [ERROR] 没找到 node。请先安装 Node.js 18+ 并加入 PATH。
echo.
pause
exit /b 1

:noEntry
echo   [ERROR] cli\index.js 不存在，确认这个 .cmd 放在项目根目录。
echo.
pause
exit /b 1

:depFail
echo   [ERROR] 依赖安装失败，请手动执行 npm install。
echo.
pause
exit /b 1

:portBusy
echo   [ERROR] 端口 %PORT% 被其它程序占用，请先双击「停止服务.cmd」，或换端口：
echo           node cli\index.js --port=5274
echo.
pause
exit /b 1
