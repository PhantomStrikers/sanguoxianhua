@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0spec-check.ps1" %*
exit /b %ERRORLEVEL%
