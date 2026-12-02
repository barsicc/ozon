@echo off
setlocal
cd /d "%~dp0"
set "PATH=C:\platform-tools;%PATH%"
".ozon-reader\Scripts\python.exe" collect-ozon.py --fast --resume ozon-catalog-20261201-003739
pause
