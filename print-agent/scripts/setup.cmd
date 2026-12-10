@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-windows.ps1"
if errorlevel 1 (
  echo.
  echo Setup did not finish. Review the message above and try again.
  pause
  exit /b 1
)
endlocal
