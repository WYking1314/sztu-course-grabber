@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   SZTU 公选课 实时蹲课系统 - 网页控制台
echo ============================================
node -v >nul 2>nul || (echo [错误] 未检测到 Node.js，请先安装 https://nodejs.org/ & pause & exit /b 1)
node src/cli.mjs ui %*
pause
