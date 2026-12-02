@echo off
setlocal enableextensions
rem find node: AGY_BRIDGE_NODE -> NVM_SYMLINK -> PATH -> common install dirs -> DSH runtime fallback
set "NODE="
if defined AGY_BRIDGE_NODE if exist "%AGY_BRIDGE_NODE%" set "NODE=%AGY_BRIDGE_NODE%"
if not defined NODE if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "NODE=%NVM_SYMLINK%\node.exe"
if not defined NODE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE (
  echo [agy-bridge] node.exe not found; set AGY_BRIDGE_NODE or add node to PATH 1>&2
  exit /b 9009
)
if not defined PLUGIN_ROOT set "PLUGIN_ROOT=%~dp0.."
if not defined AGY_BRIDGE_DATA if defined PLUGIN_DATA set "AGY_BRIDGE_DATA=%PLUGIN_DATA%"
"%NODE%" "%~dp0agy-bridge.js" %*
exit /b %ERRORLEVEL%
