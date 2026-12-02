@echo off
setlocal
set "PATH=C:\platform-tools;%PATH%"
set "ozonPy=%~dp0.ozon-reader\Scripts\python.exe"
if not exist "%ozonPy%" (
    python -m venv "%~dp0.ozon-reader"
    if errorlevel 1 goto failed
)
"%ozonPy%" -c "import uiautomator2" >nul 2>&1
if errorlevel 1 (
    "%ozonPy%" -m pip install uiautomator2
    if errorlevel 1 goto failed
)
"%ozonPy%" "%~dp0collect-ozon.py" --fast
if errorlevel 1 goto failed
pause
exit /b 0
:failed
pause
exit /b 1
