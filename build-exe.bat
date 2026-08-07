@echo off
setlocal
cd /d "%~dp0"

echo Installing runtime requirements...
python -m pip install -r requirements.txt
if errorlevel 1 goto error

echo Ensuring PyInstaller...
python -m pip install pyinstaller
if errorlevel 1 goto error

echo Reading version from version.txt...
set "APP_VERSION="
set /p APP_VERSION=<version.txt
if not defined APP_VERSION (
  echo Could not read the version from version.txt.
  goto error
)
echo Version: %APP_VERSION%

if exist dist\ModbusMaster.exe (
  echo Removing old single-file build...
  del /Q dist\ModbusMaster.exe
  if errorlevel 1 goto error
)

echo Building ModbusMaster folder...
python -m PyInstaller --noconfirm --clean ModbusMaster.spec
if errorlevel 1 goto error

copy /Y config.json dist\ModbusMaster\config.json >nul
if not exist dist\ModbusMaster\logs mkdir dist\ModbusMaster\logs

echo.
echo Build complete: dist\ModbusMaster\ModbusMaster.exe
if not defined NOPAUSE pause
exit /b 0

:error
echo.
echo Build failed.
if not defined NOPAUSE pause
exit /b 1
