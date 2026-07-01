@echo off
setlocal
cd /d "%~dp0"

echo Installing runtime requirements...
python -m pip install -r requirements.txt
if errorlevel 1 goto error

echo Ensuring PyInstaller...
python -m pip install pyinstaller
if errorlevel 1 goto error

echo Reading version from ModbusMaster.iss...
set "APP_VERSION="
for /f "tokens=3" %%v in ('findstr /b /c:"#define MyAppVersion" ModbusMaster.iss') do set "APP_VERSION=%%v"
set "APP_VERSION=%APP_VERSION:"=%"
if not defined APP_VERSION (
  echo Could not read MyAppVersion from ModbusMaster.iss.
  goto error
)
>version.txt echo %APP_VERSION%
echo Version: %APP_VERSION%

echo Building ModbusMaster.exe...
python -m PyInstaller --noconfirm --clean --onefile --windowed --name ModbusMaster --icon icon.ico --add-data "web;web" --add-data "font-awesome;font-awesome" --add-data "version.txt;." --add-data "icon.ico;." --collect-submodules pymodbus --collect-submodules serial main.py
if errorlevel 1 goto error

if not exist dist mkdir dist
copy /Y config.json dist\config.json >nul
if not exist dist\logs mkdir dist\logs

echo.
echo Build complete: dist\ModbusMaster.exe
if not defined NOPAUSE pause
exit /b 0

:error
echo.
echo Build failed.
if not defined NOPAUSE pause
exit /b 1
