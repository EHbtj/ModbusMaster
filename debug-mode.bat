@echo off
setlocal
cd /d "%~dp0" || exit /b 1

if not exist ".venv\Scripts\python.exe" (
  echo Run setup-venv.bat first.
  if not defined NOPAUSE pause
  exit /b 1
)

".venv\Scripts\python.exe" main.py --debug
set "APP_EXIT_CODE=%ERRORLEVEL%"
if not defined NOPAUSE pause
exit /b %APP_EXIT_CODE%
