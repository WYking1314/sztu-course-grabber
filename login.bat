@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   SZTU 公选课蹲课系统 - 登录
echo   使用学校统一身份认证的账号密码
echo ============================================
node src/cli.mjs sso-login %*
pause
