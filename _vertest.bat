@echo off
set "APP_VERSION="
for /f "tokens=3" %%v in ('findstr /b /c:"#define MyAppVersion" ModbusMaster.iss') do set "APP_VERSION=%%v"
set "APP_VERSION=%APP_VERSION:"=%"
echo extracted=[%APP_VERSION%]
