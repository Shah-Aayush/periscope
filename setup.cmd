@echo off
where node >nul 2>nul || (echo Periscope needs Node.js 18+ from https://nodejs.org & exit /b 1)
node "%~dp0scripts\setup.mjs" %*
