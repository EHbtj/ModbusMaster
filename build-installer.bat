@echo off
setlocal
cd /d "%~dp0"

echo === Step 1/2: Building exe via build-exe.bat ===
set "NOPAUSE=1"
call build-exe.bat
set "EXE_RESULT=%errorlevel%"
set "NOPAUSE="
if not "%EXE_RESULT%"=="0" (
  echo exe build failed. Aborting installer build.
  pause
  exit /b 1
)

if not exist dist\ModbusMaster.exe (
  echo dist\ModbusMaster.exe was not found after build.
  pause
  exit /b 1
)

echo.
echo === Step 2/2: Building installer ===
set "ISCC=ISCC.exe"
where ISCC.exe >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
)

if not exist installer mkdir installer

echo Building installer...
"%ISCC%" ModbusMaster.iss
if errorlevel 1 goto error

echo.
echo Installer build complete: installer\ModbusMasterSetup_<version>.exe
goto end

:error
echo.
echo Installer build failed. Install Inno Setup 6 or add ISCC.exe to PATH.
pause
exit /b 1

:end
pause
