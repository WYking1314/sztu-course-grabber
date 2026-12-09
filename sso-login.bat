@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   SZTU 公选课蹲课系统 - 统一认证账号密码登录
echo ============================================
node src/cli.mjs sso-login %*
pause
