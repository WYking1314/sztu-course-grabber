@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   SZTU 公选课蹲课系统 - 后台运行（无窗口）
echo ============================================
node -v >nul 2>nul || (echo [错误] 未检测到 Node.js & pause & exit /b 1)
if not exist data\logs mkdir data\logs
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'src\cli.mjs','ui' -WorkingDirectory '%CD%' -WindowStyle Hidden"
echo 已启动，稍等几秒...
timeout /t 6 >nul
echo.
echo   控制台 : http://127.0.0.1:8787/
echo   日志   : %CD%\data\logs\latest.log
echo   停止   : 双击 stop.bat
echo.
echo 后台运行时关掉这个窗口不影响，但禁用休眠；停止请用 stop.bat。
pause
