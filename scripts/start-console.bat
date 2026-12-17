@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo Starting AGY Quota Sentinel v2 (Console Mode)...
node server/index.js --open %*
pause
