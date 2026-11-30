@echo off
setlocal
set "PYTHONDONTWRITEBYTECODE=1"
set "PYTHONUTF8=1"

where py.exe >nul 2>&1
if errorlevel 1 goto path_python
py.exe -3.12 -c "import frida" >nul 2>&1
if errorlevel 1 goto path_python
set "AC7_PY=py.exe"
set "AC7_PY_OPTIONS=-3.12"
goto ready

:path_python
where python.exe >nul 2>&1
if errorlevel 1 goto missing
python.exe -c "import sys,frida; sys.exit(sys.version_info[:2] != (3,12))" >nul 2>&1
if errorlevel 1 goto missing
set "AC7_PY=python.exe"
set "AC7_PY_OPTIONS="

:ready
if /i "%~1"=="--check" goto check
"%AC7_PY%" %AC7_PY_OPTIONS% -u "%~dp0launch_native_campaign.py"
set "AC7_EXIT=%ERRORLEVEL%"
if "%AC7_EXIT%"=="0" exit /b 0
pause
exit /b %AC7_EXIT%

:check
"%AC7_PY%" %AC7_PY_OPTIONS% -c "import sys,frida; print('Python '+sys.version.split()[0]+'; Frida '+frida.__version__)"
exit /b %ERRORLEVEL%

:missing
echo Python 3.12 with Frida was not found.
echo Install Frida in Python 3.12, for example: py -3.12 -m pip install frida==17.24.0
if /i not "%~1"=="--check" pause
exit /b 1
