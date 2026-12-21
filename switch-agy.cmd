@echo off
setlocal
title AGY Account Switcher

set "AGY_BIN=%LOCALAPPDATA%\agy\bin\agy.exe"
if not exist "%AGY_BIN%" set "AGY_BIN=agy"

echo [1/2] Signing out current Antigravity session...
"%AGY_BIN%" logout

echo.
echo [2/2] Opening browser for official Google Sign-In...
"%AGY_BIN%" login
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if not "%EXIT_CODE%"=="0" (
  echo Sign-in did not complete (exit code %EXIT_CODE%).
  pause
  exit /b %EXIT_CODE%
)

"%AGY_BIN%" login --status
echo.
echo Done! Returning to Antigravity...
timeout /t 2 /nobreak >nul
endlocal
