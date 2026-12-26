@echo off
setlocal
cd /d "%~dp0" || goto error

if not exist ".venv\Scripts\python.exe" (
  echo Creating .venv...
  py -3 -m venv .venv
  if errorlevel 1 (
    python -m venv .venv
    if errorlevel 1 goto error
  )
)

echo Installing runtime requirements...
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 goto error

echo Setup complete. Run run.bat to start Modbus Master.
if not defined NOPAUSE pause
exit /b 0

:error
echo Setup failed. Check the messages above and run setup-venv.bat again.
if not defined NOPAUSE pause
exit /b 1
