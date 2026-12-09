@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PIDFILE=data\server.pid
set SERVERPID=
if exist "%PIDFILE%" for /f "usebackq tokens=*" %%p in ("%PIDFILE%") do set SERVERPID=%%p
if not "%SERVERPID%"=="" goto :killpid
echo 未找到 %PIDFILE%，尝试按端口 8787 停止...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :8787 ^| findstr LISTENING') do taskkill /PID %%a /F
goto :done
:killpid
echo 正在停止蹲课服务 (PID %SERVERPID%) ...
taskkill /PID %SERVERPID% /T /F
del "%PIDFILE%" >nul 2>nul
:done
echo 完成。
pause
