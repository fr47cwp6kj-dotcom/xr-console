@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Error: Node.js ^>= 18 is required.
  exit /b 1
)
if not exist data mkdir data
node server.mjs
