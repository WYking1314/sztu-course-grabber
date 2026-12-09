@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   SZTU 公选课 实时蹲课系统 - 后台蹲课
echo ============================================
node src/cli.mjs watch %*
pause
