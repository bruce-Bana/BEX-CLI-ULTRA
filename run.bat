@echo off
setlocal
title BEX CLI ULTRA
rem Stays in the current folder, so BEX works on whatever project you start it from.
if not exist "%~dp0node_modules" (
  echo Dependencies are missing. Run install.bat first.
  pause
  exit /b 1
)
node "%~dp0index.js" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo BEX exited with code %EXITCODE%.
  pause
)
exit /b %EXITCODE%
